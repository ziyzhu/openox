import Foundation

extension ServiceOperations {
    func attachServiceIfNeeded(_ service: Service, purpose: String) async throws {
        guard case .conversation = conversationOwner, !attachedDomains().contains(service.domain) else { return }
        _ = try await attachService(domain: service.domain, purpose: purpose)
    }

    func requireAttachedService(_ service: Service) throws {
        guard case .conversation = conversationOwner else { return }
        guard attachedDomains().contains(service.domain) else {
            Log.service.warning("ServiceOperations.invoke rejected domain=\(service.domain) reason=not-attached owner=\(conversationOwner.logLabel)")
            throw Service.InvokeError.notAttached(service.domain)
        }
    }

    func invokeAction(name: String, args: JSONValue?, session: JSONValue? = nil, pageURL: String? = nil, frameID: String? = nil, purpose: String) async throws -> JSONValue? {
        let (service, actionID) = try await resolveAction(name)
        if service.isWebService, frameID == nil {
            throw OxFunctionError(code: "frame_required", message: "Web service actions require an explicit frameId.", recovery: "Open a page or list its frames and select the matching document.")
        }
        return try await invokeAction(service: service, actionID: actionID, args: args, session: session, pageURL: pageURL, frameID: frameID, purpose: purpose)
    }

    func invokeAction(service: Service, actionID: String, args: JSONValue?, session: JSONValue? = nil, pageURL: String? = nil, frameID: String? = nil, purpose: String) async throws -> JSONValue? {
        guard !service.isMCPService || serviceManager.service(domain: service.domain) === service else {
            throw RuntimeError.bridge("This MCP connection changed or was removed. Inspect the current service before invoking it.")
        }
        try await attachServiceIfNeeded(service, purpose: purpose)
        try requireAttachedService(service)
        let hostStandard = !service.isWebService && service.definition.standardServiceActions.contains { $0.id == actionID }
        if service.isMCPService, !hostStandard, await service.loadManifest(reason: .invoke) == nil {
            throw RuntimeError.bridge("Service capabilities are unavailable; invoke the server's authorize action if authorization is required")
        }
        try service.definition.validateStandardServiceActions()
        var input = args ?? .object([:])
        if session != nil || pageURL != nil {
            guard service.isWebService, let baseURL = service.definition.baseURL else {
                throw RuntimeError.bridge("Session routing is supported only for web services")
            }
            _ = try service.executionURL(defaultURL: baseURL, session: session, pageURL: pageURL)
        }
        if frameID != nil, !service.isWebService || pageURL != nil {
            throw RuntimeError.bridge("frameId requires a web service and cannot be combined with pageUrl.")
        }
        let qualifiedName = service.definition.qualifiedActionName(actionID)
        guard let action = service.definition.action(actionID), let inputSchema = service.definition.inputSchema(for: action) else {
            throw Service.InvokeError.unknown(qualifiedName)
        }
        if service.isWebService, actionID == "search", service.definition.standardServiceActions.contains(where: { $0.id == actionID }),
           let schema = ModelGuidance.standardServiceActions.objectValue?["web"]?.arrayValue?.first(where: { $0.objectValue?["id"] == .string(actionID) })?.objectValue?["inputSchema"],
           let maximum = inputSchema.objectValue?["properties"]?.objectValue?["limit"]?.objectValue?["maximum"]?.intValue {
            let violations = JSONSchemaValidator.validate(input, against: schema, definitions: [:])
            guard violations.isEmpty else { throw Service.InvokeError.invalidInput(qualifiedName, violations) }
            var fields = input.objectValue ?? [:]
            fields["limit"] = .int(min(fields["limit"]?.intValue ?? 10, maximum))
            input = .object(fields)
        }
        let recordedInput: JSONValue = session == nil && pageURL == nil && frameID == nil ? input : .object([
            "input": input,
            "session": session ?? .null,
            "pageUrl": pageURL.map(JSONValue.string) ?? .null,
            "frameId": frameID.map(JSONValue.string) ?? .null,
        ])
        let prepared = try SecretAttempt.prepare(input, scope: native.id, caller: service.definition.actionNamespace)
        if !prepared.keys.isEmpty, hostStandard {
            throw RuntimeError.bridge("Secret references are not supported for this action")
        }
        input = prepared.args
        let inputViolations = JSONSchemaValidator.validate(
            input,
            against: inputSchema,
            definitions: service.definition.definitions,
            allowingSecretReferences: !prepared.keys.isEmpty
        )
        guard inputViolations.isEmpty else {
            throw Service.InvokeError.invalidInput(qualifiedName, inputViolations)
        }
        return try await recorded("ox.service.invoke(\(service.definition.qualifiedActionName(actionID)))", recordedInput, purpose: purpose) {
            if actionID != WebConversationContract.actionID || WebConversationContract.requiresApproval(input) {
                try await self.requireApproval(
                    action: qualifiedName,
                    defaultPolicy: action.defaultPolicy,
                    args: recordedInput.toAny(),
                    purpose: purpose
                )
            }
            try self.requireAttachedService(service)
            if hostStandard {
                let value = try await self.invokeStandardServiceAction(service, actionID: actionID, purpose: purpose)
                let violations = JSONSchemaValidator.validate(value ?? .null, against: action.outputSchema ?? .null, definitions: [:])
                guard violations.isEmpty else { throw Service.InvokeError.invalidOutput(qualifiedName, violations) }
                return value
            }
            let secrets = prepared.keys.isEmpty ? nil : SecretAttempt(consumer: qualifiedName, keys: prepared.keys) { use, label in
                do {
                    try await self.requireApproval(
                        action: use.action,
                        defaultPolicy: .ask,
                        purpose: purpose,
                        prompt: L10n.string("Allow \(service.title) to use the saved login \(label)?\nOx fills it in only on that website. It never enters the conversation.")
                    )
                    return true
                } catch {
                    return false
                }
            }
            let lazyApproval = WebSessionContract.isEnabled(service.definition) && actionID == WebSessionContract.loginAction
            if let secrets, !lazyApproval, await !secrets.authorize() {
                throw OxFunctionError(code: "permission_denied", message: "\(qualifiedName): the user did not allow this action to use the saved secret.", recovery: "Stop. Do not retry with the same secret unless the user asks; offer manual login instead.")
            }
            let approve: @MainActor (String, Any?) async -> Bool = { name, args in
                guard service.isWebService,
                      name == service.definition.qualifiedActionName(WebSessionContract.listAction),
                      name != qualifiedName else { return true }
                do {
                    try await self.requireApproval(action: name, defaultPolicy: .allow, args: args, purpose: purpose)
                    return true
                } catch {
                    return false
                }
            }
            try self.requireAttachedService(service)
            if let frameID {
                return try await self.invokeFrameAction(service: service, actionID: actionID, input: input,
                                                       frameID: frameID, session: session, secrets: secrets, purpose: purpose)
            }
            if service.isWebService, WebSessionContract.isEnabled(service.definition), actionID == WebSessionContract.loginAction {
                return try await self.invokeLogin(service: service, input: input, session: session, pageURL: pageURL,
                                                  secrets: secrets, approve: approve)
            }
            if service.definition.supportsConversation, actionID == WebConversationContract.actionID {
                let attachments = try await resolveConversationAttachments(input.objectValue?["attachments"]?.arrayValue ?? [])
                return try await serviceManager.invokeConversation(service: service, args: input, owner: conversationOwner, attachments: attachments, session: session, pageURL: pageURL, approve: approve)
            }
            let result: Result<JSONValue, Error>
            switch service.implementation {
            case .api(let implementation):
                result = await implementation.invoke(service: service, actionID: actionID, args: input, secrets: secrets, approve: approve)
            case .iOS(let implementation):
                let dispatched = try await secrets?.substitute(input, caller: service.definition.actionNamespace) ?? input
                result = await implementation.invoke(
                    service: service, actionID: actionID, args: dispatched, purpose: purpose,
                    approve: approve,
                    nativeInvocation: { _, id, args, purpose in
                        try await self.native.invoke(service: service, actionID: id, args: args, purpose: purpose)
                    }
                )
            case .mcp(let implementation):
                let dispatched = try await secrets?.substitute(input, caller: service.definition.actionNamespace) ?? input
                result = await implementation.invoke(
                    service: service, actionID: actionID, args: dispatched,
                    approve: approve, readFile: { try await self.readMCPFile($0, purpose) }, receiveFiles: receiveFiles
                )
            case .web:
                result = await service.invokeAction(
                    actionID,
                    args: input,
                    session: session,
                    pageURL: pageURL,
                    secrets: secrets,
                    scopeID: self.native.id,
                    approve: approve
                )
            }
            defer { secrets?.releaseRendering() }
            let raw = try result.get()
            return secrets?.redact(raw) ?? raw
        }
    }

}

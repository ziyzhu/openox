import Foundation

extension Conversation {
    private static let maximumWaitSeconds = 600
    private static let defaultWaitSeconds = 120
    private static let maximumMessageCharacters = 4_000

    public func deleteConversation(id: String, purpose: String) async throws -> JSONValue? {
        try requireProfileMutation(Actions.conversationDelete)
        guard let targetID = UUID(uuidString: id), let manager = conversationManager else {
            throw RuntimeError.bridge("ox.conversation.delete: a valid conversation ID and active Profile are required.")
        }
        let target = try await manager.deletionTarget(targetID, requestedBy: self)
        let args: JSONValue = .object([
            "id": .string(targetID.uuidString),
            "title": .string(target.displayTitle),
            "effect": .string(L10n.string("This removes the conversation from your history. This can't be undone.")),
        ])
        return try await tracked(Actions.conversationDelete, args, purpose: purpose) {
            try Task.checkCancellation()
            _ = try await manager.deletionTarget(targetID, requestedBy: self)
            guard let deletion = manager.delete(targetID) else {
                throw RuntimeError.bridge("ox.conversation.delete: the conversation is no longer available.")
            }
            try await deletion.value
            Log.session.info("bridge.conversation.delete caller=\(self.id) target=\(targetID)")
            return .object(["id": .string(targetID.uuidString), "deleted": .bool(true)])
        }
    }

    public func startChildConversation(options: JSONValue, purpose: String) async throws -> JSONValue? {
        try requireProfileMutation(Actions.conversationStart)
        let fields = options.objectValue ?? [:]
        guard let prompt = fields["prompt"]?.stringValue?.trimmingCharacters(in: .whitespacesAndNewlines), !prompt.isEmpty else {
            throw RuntimeError.bridge("ox.conversation.start: prompt must not be empty.")
        }
        let title = fields["title"]?.stringValue?.trimmingCharacters(in: .whitespacesAndNewlines)
        let domains = fields["services"]?.arrayValue?.compactMap(\.stringValue) ?? []
        var agent = try Self.childAgent(fields)
        let modelFields = fields["model"].flatMap { $0 == .null ? nil : $0 }
        var localModel: ProviderRegistry.SelectedModel?
        if let modelFields, var binding = agent {
            let model = try await Self.remoteModel(modelFields.objectValue ?? [:], endpoint: binding.endpoint, action: "ox.conversation.start")
            binding.model = model.reference
            binding.thinkingLevel = modelFields.objectValue?["thinkingLevel"]?.stringValue
            agent = binding
        } else if let modelFields {
            localModel = try await resolveAppModelSelection(modelFields, current: nil)
        }
        var argFields: [String: JSONValue] = ["prompt": .string(prompt), "title": .string(title ?? ""), "services": .array(domains.map(JSONValue.string))]
        if let agent { argFields["agent"] = .string(RemoteAgentDirectory.shared.displayName(for: agent.endpoint)) }
        if let folder = agent?.folder { argFields["folder"] = .string(folder) }
        if let modelFields { argFields["model"] = modelFields }
        let args: JSONValue = .object(argFields)
        return try await tracked(Actions.conversationStart, args, purpose: purpose) {
            try self.requireProfileMutation(Actions.conversationStart)
            guard let manager = self.conversationManager else {
                throw RuntimeError.bridge("ox.conversation.start: an active Profile is required.")
            }
            let services = domains.isEmpty ? [] : try await self.serviceManager.prepareServices(
                domains: domains,
                locale: AppLocale.shared.serviceLocale(for: AppRegion.shared.region)
            )
            try Task.checkCancellation()
            let child = try await manager.startChild(prompt: prompt, title: title, services: services, agent: agent, model: localModel, requestedBy: self)
            return Self.childValue(child)
        }
    }

    private static func childAgent(_ fields: [String: JSONValue]) throws -> RemoteAgentBinding? {
        guard let name = fields["agent"]?.stringValue?.trimmingCharacters(in: .whitespacesAndNewlines), !name.isEmpty else {
            if fields["folder"] != nil { throw RuntimeError.bridge("ox.conversation.start: folder requires agent.") }
            return nil
        }
        let directory = RemoteAgentDirectory.shared
        guard let agent = directory.agent(named: name) else {
            let names = directory.agents.map(\.name)
            throw OxFunctionError(code: "unknown_agent", message: "ox.conversation.start: no agent named \"\(name)\".",
                recovery: names.isEmpty ? "No remote agents are set up; omit agent to run on this device, or ask the user to add one in Settings → Agents."
                    : "Use one of: \(names.joined(separator: ", ")); or omit agent to run on this device.")
        }
        let folder = fields["folder"]?.stringValue?.trimmingCharacters(in: .whitespacesAndNewlines)
        return RemoteAgentBinding(endpoint: agent.endpoint, model: directory.newConversationModel(for: agent.endpoint), folder: folder?.isEmpty == false ? folder : nil)
    }

    public func sendChildConversation(id: String, text: String, purpose: String) async throws -> JSONValue? {
        let text = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty else { throw RuntimeError.bridge("ox.conversation.send: text must not be empty.") }
        return try await tracked(Actions.conversationSend, .object(["id": .string(id), "text": .string(text)]), purpose: purpose) {
            let child = try await self.loadChild(id)
            child.enqueue(text)
            Log.session.info("delegation.send parent=\(self.id) child=\(child.id) chars=\(text.count)")
            return Self.childValue(child)
        }
    }

    public func waitChildConversation(id: String, timeoutSeconds: Int?, purpose: String) async throws -> JSONValue? {
        let timeout = min(max(timeoutSeconds ?? Self.defaultWaitSeconds, 1), Self.maximumWaitSeconds)
        return try await tracked(Actions.conversationWait, .object(["id": .string(id), "timeoutSeconds": .int(timeout)]), purpose: purpose) {
            let child = try await self.loadChild(id)
            let deadline = Date().addingTimeInterval(TimeInterval(timeout))
            while ChildConversationState(child) == .running, !child.hasPendingInteraction, Date() < deadline {
                try await Task.sleep(for: .milliseconds(100))
            }
            let state = ChildConversationState(child)
            Log.session.info("delegation.wait parent=\(self.id) child=\(child.id) state=\(state.label) timeout=\(timeout)")
            var value = Self.childValue(child).objectValue ?? [:]
            if state != .running, let reply = Self.latestReply(in: child.transcript) { value["reply"] = .string(reply) }
            return .object(value)
        }
    }

    public func readConversation(id: String, after: String?, around: String?, purpose: String) async throws -> JSONValue? {
        var args: [String: JSONValue] = ["id": .string(id)]
        if let after { args["after"] = .string(after) }
        if let around { args["around"] = .string(around) }
        return try await tracked(Actions.conversationRead, .object(args), purpose: purpose) {
            let reference = try self.storedConversation(id, action: Actions.conversationRead)
            var request: [String: JSONValue] = ["action": .string("conversationMessages"), "reference": reference.value]
            if let after { request["after"] = .int(try Self.entryID(after, action: Actions.conversationRead)) }
            if let around { request["around"] = .int(try Self.entryID(around, action: Actions.conversationRead)) }
            let started = ContinuousClock.now
            guard try await self.isStoredConversation(reference) else { throw Self.unknownConversation(id, action: Actions.conversationRead) }
            let page = try await DurableProfileStore.shared.command(scope: self.scope, value: .object(request)).objectValue ?? [:]
            let targetID = reference.compatibilityID.rawValue
            let child = self.conversationManager?.children(of: self).first {
                (try? DurableProfileStore.shared.reference(for: ConversationID($0.id), in: self.scope)) == reference
            }
            var value: [String: JSONValue]
            if let child { value = child.value.objectValue ?? [:] }
            else { value = ["id": .string(targetID.uuidString), "title": .string(await self.conversationTitle(reference, stored: page["title"]))] }
            value["path"] = .string("conversations/\(reference.conversationID)")
            value["messages"] = page["messages"] ?? .array([])
            value["cursor"] = page["cursor"] ?? .null
            Log.session.info("bridge.conversation.read caller=\(self.id) target=\(targetID) child=\(child != nil) messages=\(page["messages"]?.arrayValue?.count ?? 0) ms=\(Int(TurnLatencyTrace.milliseconds(started.duration(to: .now))))")
            return .object(value)
        }
    }

    public func searchConversations(arguments: JSONValue, purpose: String) async throws -> JSONValue? {
        try await tracked(Actions.conversationSearch, arguments, purpose: purpose) {
            let fields = arguments.objectValue ?? [:]
            guard let query = fields["query"]?.stringValue?.trimmingCharacters(in: .whitespacesAndNewlines), !query.isEmpty else {
                throw OxFunctionError(code: "invalid_arguments", message: "ox.conversation.search: query must not be empty.", recovery: "Pass the words to look for.")
            }
            var request: [String: JSONValue] = ["action": .string("conversationSearch"), "query": .string(query)]
            if let conversation = fields["conversation"]?.stringValue {
                let reference = try self.storedConversation(conversation, action: Actions.conversationSearch)
                guard try await self.isStoredConversation(reference) else { throw Self.unknownConversation(conversation, action: Actions.conversationSearch) }
                request["conversation"] = .int(reference.conversationID)
            }
            for key in ["role", "limit"] { if let value = fields[key] { request[key] = value } }
            for key in ["after", "before"] {
                guard let text = fields[key]?.stringValue else { continue }
                guard let date = ISODate.parse(text) else {
                    throw OxFunctionError(code: "invalid_arguments", message: "ox.conversation.search: \(key) must be an ISO 8601 time.", recovery: "Use a time such as 2026-01-31T00:00:00Z.")
                }
                request[key] = .double(date.timeIntervalSince1970 * 1000)
            }
            guard let profileID = self.scope.profileID else { throw Self.noProfile(Actions.conversationSearch) }
            let started = ContinuousClock.now
            let found = try await DurableProfileStore.shared.command(scope: self.scope, value: .object(request)).objectValue?["results"]?.arrayValue ?? []
            var titles: [Int: String] = [:]
            var results: [JSONValue] = []
            for item in found {
                guard var fields = item.objectValue, let number = fields.removeValue(forKey: "conversationID")?.intValue else { continue }
                let reference = DurableConversationReference(profileID: profileID, conversationID: number)
                if titles[number] == nil { titles[number] = await self.conversationTitle(reference, stored: fields["title"]) }
                fields["id"] = .string(reference.compatibilityID.description)
                fields["path"] = .string("conversations/\(number)")
                fields["title"] = .string(titles[number] ?? "")
                results.append(.object(fields))
            }
            Log.session.info("bridge.conversation.search caller=\(self.id) results=\(results.count) scoped=\(request["conversation"] != nil) ms=\(Int(TurnLatencyTrace.milliseconds(started.duration(to: .now))))")
            return .object(["results": .array(results)])
        }
    }

    private static func noProfile(_ action: String) -> OxFunctionError {
        OxFunctionError(code: "profile_required", message: "\(action): no Profile is open.", recovery: "Ask the user to open a Profile.")
    }

    private static func entryID(_ text: String, action: String) throws -> Int {
        guard let id = Int(text), id >= 0 else {
            throw OxFunctionError(code: "invalid_arguments", message: "\(action): \(text) is not a message position.", recovery: "Use an entryId from ox.conversation.search or the cursor from a previous read.")
        }
        return id
    }

    private func storedConversation(_ id: String, action: String) throws -> DurableConversationReference {
        guard let profileID = scope.profileID, StorageRoot.currentScope == scope else { throw Self.noProfile(action) }
        if let number = Int(id), (0...9_007_199_254_740_991).contains(number) { return DurableConversationReference(profileID: profileID, conversationID: number) }
        guard let rawID = UUID(uuidString: id), let reference = try? DurableProfileStore.shared.reference(for: ConversationID(rawID), in: scope) else {
            throw Self.unknownConversation(id, action: action)
        }
        return reference
    }

    private func isStoredConversation(_ reference: DurableConversationReference) async throws -> Bool {
        let found = try await DurableProfileStore.shared.command(scope: scope, value: .object(["action": .string("conversationVisible"), "reference": reference.value]))
        return found.objectValue?["visible"]?.boolValue == true
    }

    private func conversationTitle(_ reference: DurableConversationReference, stored: JSONValue?) async -> String {
        if let title = stored?.stringValue, !title.isEmpty { return title }
        let id = reference.compatibilityID
        if let held = conversationManager?.summary(id.rawValue) { return held.displayTitle }
        return await repository.conversationSummary(id, in: scope)?.displayTitle ?? ""
    }

    private static func unknownConversation(_ id: String, action: String) -> OxFunctionError {
        OxFunctionError(code: "not_found", message: "\(action): \(id) is not a saved conversation in this Profile.", recovery: "Use an id from ox.conversation.search or ox.conversation.children, or a number listed under conversations/.")
    }

    public func stopChildConversation(id: String, purpose: String) async throws -> JSONValue? {
        try await tracked(Actions.conversationStop, .object(["id": .string(id)]), purpose: purpose) {
            let child = try await self.loadChild(id)
            let wasRunning = child.isBusy
            child.stopCurrentTurn()
            Log.session.info("delegation.stop parent=\(self.id) child=\(child.id) by=parent wasRunning=\(wasRunning)")
            return .object(["id": .string(child.id.uuidString), "wasRunning": .bool(wasRunning)])
        }
    }

    public func listChildConversations(purpose: String) async throws -> JSONValue? {
        try await tracked(Actions.conversationChildren, .object([:]), purpose: purpose) {
            let children = self.conversationManager?.children(of: self) ?? []
            return .object(["children": .array(children.map(\.value))])
        }
    }

    private func loadChild(_ id: String) async throws -> Conversation {
        guard let rawID = UUID(uuidString: id), let manager = conversationManager else {
            throw OxFunctionError(code: "invalid_arguments", message: "ox.conversation: a valid child conversation id is required.", recovery: "Use an id from the child_conversations section or ox.conversation.children.")
        }
        return try await manager.child(rawID, of: self)
    }

    private static func childValue(_ child: Conversation) -> JSONValue {
        ChildConversationSnapshot(id: child.id, title: child.metadata.displayTitle,
            state: ChildConversationState(child), updatedAt: child.metadata.activityDate).value
    }

    private static func replyTexts(in transcript: [Block]) -> [String] {
        transcript.reversed().prefix {
            if case .userText(let text, _) = $0.kind { text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty } else { true }
        }.reversed().compactMap { block in
            guard case .agentContent(let items) = block.kind else { return nil }
            let text = items.compactMap { if case .text(let value) = $0 { value } else { nil } }.joined(separator: "\n").trimmingCharacters(in: .whitespacesAndNewlines)
            return text.isEmpty ? nil : String(text.prefix(maximumMessageCharacters))
        }
    }

    private static func latestReply(in transcript: [Block]) -> String? {
        let text = replyTexts(in: transcript).joined(separator: "\n\n")
        return text.isEmpty ? nil : String(text.prefix(maximumMessageCharacters))
    }
}

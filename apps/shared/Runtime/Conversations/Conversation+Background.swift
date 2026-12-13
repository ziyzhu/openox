import Foundation

extension Conversation {
    func backgroundRoute() async throws -> DurableConversationRoute {
        guard !isTemporary else {
            throw OxFunctionError(code: "profile_required", message: "execute: Temporary conversations can't schedule background executions.",
                recovery: "Ask the user to continue in a Profile stored on this device.")
        }
        if case .remote = agentRoute {
            throw OxFunctionError(code: "not_supported", message: "execute: Background executions run only with the on-device agent.",
                recovery: "Run the work in this turn instead.")
        }
        try await durablePreparation?.value
        guard let route = durableRoute, route.reference != nil else { throw RuntimeError.bridge("Pi conversation is not attached") }
        return route
    }

    var acceptsBackgroundRuns: Bool {
        !isTemporary && durableRoute?.reference != nil && StorageRoot.currentScope == scope
    }

    func runBackgroundExecution(jobID: String, purpose: String, source: String) async -> JSONValue {
        let bridge = BackgroundExecutionBridge(owner: self, jobID: jobID)
        let started = ContinuousClock.now
        Log.session.info("BackgroundExecution.start conversation=\(id) job=\(jobID) purpose=\(LogPrivacy.text(purpose, limit: 80)) sourceBytes=\(source.utf8.count)")
        let output: String
        let failure: String?
        do {
            let result = try await VirtualMachine().run(source: source, bridge: bridge, timeout: BackgroundExecutions.maxRunSeconds)
            output = Self.backgroundText(logs: result.logs, returned: result.value.map { $0.stringValue ?? $0.jsonString() })
            failure = nil
        } catch {
            output = Self.backgroundText(logs: (error as? VirtualMachine.Error)?.logs ?? [], returned: nil)
            failure = error.localizedDescription
        }
        let bounded = Self.bounded(output)
        Log.session.info("BackgroundExecution.end conversation=\(id) job=\(jobID) outcome=\(failure == nil ? "succeeded" : "failed") ms=\(TurnLatencyTrace.milliseconds(started.duration(to: .now))) outputBytes=\(output.utf8.count) truncated=\(bounded.truncated)")
        var value: [String: JSONValue] = ["status": .string(failure == nil ? "succeeded" : "failed"), "output": .string(bounded.text), "truncated": .bool(bounded.truncated)]
        if let failure { value["error"] = .string(String(failure.prefix(4_000))) }
        return .object(value)
    }

    private static func backgroundText(logs: [VirtualMachineLog], returned: String?) -> String {
        var items = logs.map { $0.level == "log" ? $0.message : "[\($0.level)] \($0.message)" }
        if let returned { items.append(returned) }
        return items.joined(separator: "\n")
    }

    private static func bounded(_ text: String) -> (text: String, truncated: Bool) {
        guard text.utf8.count > BackgroundExecutions.maxOutputBytes else { return (text, false) }
        var prefix = Substring(text)
        while prefix.utf8.count > BackgroundExecutions.maxOutputBytes { prefix = prefix.dropLast() }
        return (String(prefix), true)
    }

    func backgroundFetch(url: String, options: JSONValue?, fetchedBytes: Int) async throws -> (JSONValue, Int) {
        try Self.validateFetchOptions(options)
        let request = try WebFetchRequest(url: url)
        let response = try await WebFetchClient.shared.fetch(request)
        guard fetchedBytes + response.data.count <= WebExecutionLimits.maxBytes else { throw WebFetchError.executionTooLarge }
        Log.session.info("BackgroundExecution.fetch conversation=\(id) url=\(LogPrivacy.url(request.url.absoluteString)) bytes=\(response.data.count)")
        return (try await readFetchedResource(response, options: options), response.data.count)
    }

    func backgroundFileOperation(name: String, arguments: JSONValue) async throws -> JSONValue {
        let route = try await backgroundRoute()
        guard var args = arguments.objectValue else { throw RuntimeError.bridge("Invalid filesystem operation") }
        let validated = try await route.session.runtime.command(.object(["action": .string("filesystemValidate"),
            "operation": .string(name), "arguments": .object(args), "profileID": .string(route.profileID.uuidString),
            "conversationID": .int(route.conversationID)]))
        guard let fields = validated.objectValue, let path = fields["path"]?.stringValue else { throw RuntimeError.bridge("Invalid agent filesystem request") }
        let folder = "conversations/\(route.conversationID)"
        guard path == folder || path.hasPrefix(folder + "/") else {
            throw OxFunctionError(code: "permission_denied", message: "Background executions can only use this conversation's working folder (\(folder)).",
                recovery: "Use paths relative to the working folder.")
        }
        if ["write", "edit", "mkdir"].contains(name) { try requireProfileMutation("ox.fs.\(name)") }
        args = fields
        let purpose = args["purpose"]?.stringValue ?? "\(name.capitalized) \(path)"
        let result = try await route.session.host.fileSystem(owner: self, runtime: route.session.runtime, profileID: route.profileID,
            operation: name, arguments: .object(args.merging(["purpose": .string(purpose)]) { _, value in value }),
            mounts: [.object(["path": .string("conversations"), "access": .string("readWrite")])])
        Log.session.info("BackgroundExecution.fs conversation=\(id) operation=\(name) path=\(path)")
        return result
    }
}

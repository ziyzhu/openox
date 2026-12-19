import Foundation

extension Conversation {
    func backgroundRoute() async throws -> DurableConversationRoute {
        guard !isTemporary else {
            throw OxFunctionError(code: "profile_required", message: "execute: Temporary conversations can't schedule background executions.",
                recovery: "Ask the user to continue in a Profile stored on this device.")
        }
        try await durablePreparation?.value
        guard let route = durableRoute, route.reference != nil else { throw RuntimeError.bridge("Pi conversation is not attached") }
        return route
    }

    var acceptsBackgroundRuns: Bool {
        !isTemporary && durableRoute?.reference != nil && StorageRoot.currentScope == scope
    }

    func runBackgroundExecution(jobID: String, purpose: String, source: String) async -> JSONValue {
        let execution = backgroundExecutions.begin()
        executions[execution] = ExecutionContext()
        let started = ContinuousClock.now
        Log.session.info("BackgroundExecution.start conversation=\(id) job=\(jobID) purpose=\(LogPrivacy.text(purpose, limit: 80)) sourceBytes=\(source.utf8.count)")
        var output: String
        var failure: String?
        do {
            let result = try await Execution.$currentID.withValue(execution) {
                try await VirtualMachine().run(source: source, bridge: self, timeout: BackgroundExecutions.maxRunSeconds)
            }
            output = Self.backgroundText(logs: result.logs, returned: result.value.map { $0.stringValue ?? $0.jsonString() })
            failure = nil
        } catch {
            output = Self.backgroundText(logs: (error as? VirtualMachine.Error)?.logs ?? [], returned: nil)
            failure = error.localizedDescription
        }
        cancelInteractions(of: execution)
        let redactions = executionRedactions(execution)
        executions[execution] = nil
        let invocations = backgroundExecutions.end(execution)
        if !redactions.isEmpty {
            output = SecretAttempt.redact(output, values: redactions)
            failure = failure.map { SecretAttempt.redact($0, values: redactions) }
        }
        if failure != nil, !invocations.isEmpty, let receipt = try? ConversationTool.failureReceipt(invocations, omittedCalls: 0) {
            output += (output.isEmpty ? "" : "\n\n") + receipt
        }
        let bounded = Self.bounded(output)
        Log.session.info("BackgroundExecution.end conversation=\(id) job=\(jobID) outcome=\(failure == nil ? "succeeded" : "failed") ms=\(TurnLatencyTrace.milliseconds(started.duration(to: .now))) calls=\(invocations.count) outputBytes=\(output.utf8.count) truncated=\(bounded.truncated)")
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
}

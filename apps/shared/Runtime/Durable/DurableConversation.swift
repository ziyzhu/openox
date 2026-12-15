import Foundation
import Synchronization

nonisolated private enum SubmissionCancellation {
    case ready
    case aborting(Task<Void, Never>)
    case settled
}

nonisolated struct DurableConversationRoute: Sendable {
    let session: DurableProfileStore.Session
    let conversationID: Int
    let profileID: UUID
    let fileScope: ProfileScope?
    let reference: DurableConversationReference?

    var runtimeReference: JSONValue {
        DurableConversationReference(profileID: profileID, conversationID: conversationID).value
    }
}

extension Conversation {
    enum DurableBinding {
        case detached
        case deferred(@MainActor () -> Task<Void, Error>)
        case preparing(Task<Void, Error>, route: DurableConversationRoute?)
        case attached(DurableConversationRoute)
    }

    var durableRoute: DurableConversationRoute? {
        switch durableBinding {
        case .preparing(_, let route): route
        case .attached(let route): route
        case .detached, .deferred: nil
        }
    }

    var startedDurablePreparation: Task<Void, Error>? {
        if case .preparing(let task, _) = durableBinding { task } else { nil }
    }

    var isDurablePreparationDeferred: Bool {
        if case .deferred = durableBinding { true } else { false }
    }

    var conversationReference: DurableConversationReference? { durableRoute?.reference }
}

extension Conversation {
    func resourceFiles() async throws -> ReadOnlyFiles {
        try await durablePreparation?.value
        guard let route = durableRoute, route.session.resources.scope == route.profileID.uuidString else {
            throw RuntimeError.bridge("Agent filesystem mounts are not installed in this runtime scope")
        }
        return route.session.resources
    }

    func fileSystemLocation(_ path: String, defaultRoot: Bool = false) async throws -> VirtualFileSystem.Location {
        try virtualMachine.fileSystem.location(path, defaultRoot: defaultRoot, resources: await resourceFiles())
    }

    func renderPrompt(configuration: AgentConfiguration) async throws -> RenderedConversationPrompt {
        let runtime: DurableRuntime
        if isDurablePreparationDeferred {
            runtime = try await DurableProfileStore.shared.session(in: scope).runtime
        } else {
            try await durablePreparation?.value
            guard let route = durableRoute else { throw RuntimeError.bridge("Pi conversation preparation has not completed") }
            runtime = route.session.runtime
        }
        let value = try await runtime.command(.object([
            "action": .string("composePrompt"), "promptState": configuration.promptState,
        ]))
        return try JSONDecoder().decode(RenderedConversationPrompt.self, from: Data(value.jsonString().utf8))
    }

    func prepareDurableConversation(configuration: AgentConfiguration) async throws -> JSONValue {
        try Task.checkCancellation()
        guard let route = durableRoute else { throw RuntimeError.bridge("Pi conversation preparation has not completed") }
        let session = route.session
        let conversationID = route.conversationID
        if let reference = route.reference {
            guard reference.profileID == scope.profileID else {
                throw RuntimeError.bridge("Conversation does not belong to its Profile")
            }
        }
        try await session.host.bind(conversationID: conversationID, scope: scope, configuration: configuration, runtime: session.runtime,
                                    runtimeProfileID: route.profileID.uuidString, logConversation: id.uuidString, fileScope: route.fileScope,
                                    isolatedFiles: route.reference == nil) { [weak self] event in
            await self?.receiveAgentEvent(event)
        }
        let effort = configuration.model.selectedReasoningEffort
        let thinkingLevel = effort.flatMap { ["off", "minimal", "low", "medium", "high", "xhigh", "max"].contains($0) ? $0 : nil }
        let config: JSONValue = .object([
            "model": .string(configuration.model.id), "promptState": configuration.promptState,
            "isolatedFiles": .bool(route.reference == nil),
            "providerID": .string(configuration.client.id),
            "thinkingLevel": thinkingLevel.map(JSONValue.string) ?? .null,
            "nativeReasoningEffort": thinkingLevel == nil ? effort.map(JSONValue.string) ?? .null : .null,
            "contextWindow": .int(configuration.model.maxContext), "maxTokens": .int(configuration.model.maxTokens),
            "reasoning": .bool(configuration.model.reasoning),
            "systemUpdates": .bool(configuration.model.systemUpdates && configuration.client.wireProtocol(for: configuration.model) != .geminiGenerateContent),
            "toolExecutionMode": .string(configuration.toolExecutionMode == .parallel ? "parallel" : "sequential"),
            "tools": .array(configuration.tools.map { .object([
                "name": .string($0.name), "description": .string($0.description), "parameters": $0.parameters,
                "executionMode": .string($0.executionMode == .parallel ? "parallel" : "sequential"),
            ]) }),
            "messages": .array([]),
        ])
        let attachment = try await session.runtime.command(.object(["action": .string("attach"), "config": config, "conversationID": .int(conversationID)]))
        guard attachment.objectValue?["reference"] == route.runtimeReference else { throw RuntimeError.bridge("Native attachment returned another conversation identity") }
        let reference = route.runtimeReference
        let firstAttachment = preparedConfiguration == nil
        preparedConfiguration = configuration
        if firstAttachment { backgroundExecutions.refresh() }
        return reference
    }

    func submit(_ input: ConversationInput, submissionID: SubmissionID, configuration: AgentConfiguration, continuing: Bool = false,
                backgroundJob: String? = nil) async throws -> ConversationRunResult {
        if case .remote(let binding) = agentRoute {
            guard let backgroundJob else { return try await submitRemote(input, configuration: configuration, binding: binding, resending: continuing) }
            let text = try await backgroundExecutions.followUpText(backgroundJob)
            let result = try await submitRemote(ConversationInput(text: text, turnState: input.turnState), configuration: configuration,
                binding: binding, resending: false, background: true)
            if result.outcome != .aborted { await backgroundExecutions.acknowledge(backgroundJob) }
            return result
        }
        let content = input.messages.flatMap { message -> [JSONValue] in
            if case .user = message {
                return DurableMessageCodec.message(message, provider: configuration.client.id, profileID: scope.profileID).objectValue?["content"]?.arrayValue ?? []
            }
            return []
        }
        var fields: [String: JSONValue] = ["content": .array(content), "requestID": .string(submissionID.rawValue.uuidString)]
        if let turnState = input.turnState { fields["turnState"] = turnState }
        if let backgroundJob { fields["backgroundJob"] = .string(backgroundJob) }
        return try await executeSubmission(action: continuing ? "continue" : "run", fields: fields, configuration: configuration)
    }

    func resumeSubmission(_ submissionID: Int, requestID: String?) async throws -> ConversationRunResult {
        var fields: [String: JSONValue] = ["submissionID": .int(submissionID)]
        if let requestID { fields["requestID"] = .string(requestID) }
        return try await executeSubmission(action: "resumeExisting", fields: fields,
            configuration: agentConfiguration(client: client, model: model))
    }

    private func executeSubmission(action: String, fields: [String: JSONValue], configuration: AgentConfiguration) async throws -> ConversationRunResult {
        try Task.checkCancellation()
        guard let route = durableRoute else { throw RuntimeError.bridge("Pi conversation preparation has not completed") }
        let cancellation = Mutex(SubmissionCancellation.ready)
        let result: ConversationRunResult
        do {
            _ = try await prepareDurableConversation(configuration: configuration)
            try Task.checkCancellation()
            let request = fields.merging(["action": .string(action), "conversationID": .int(route.conversationID)]) { _, value in value }
            let response = try await withTaskCancellationHandler {
                try await route.session.runtime.command(.object(request))
            } onCancel: {
                cancellation.withLock { state in
                    guard case .ready = state else { return }
                    state = .aborting(Task {
                        do {
                            _ = try await route.session.runtime.command(.object(["action": .string("abort"),
                                "conversationID": .int(route.conversationID)]))
                        } catch { Log.agent.error("PiDurable abort failed conversation=\(route.conversationID)", error: error) }
                    })
                }
            }
            let status = response.objectValue?["receipt"]?.objectValue?["status"]?.stringValue
            let failure = await route.session.host.failure(conversationID: route.conversationID)
            let outcome: ConversationRunOutcome = Task.isCancelled || failure?.0 == "aborted" ? .aborted : status == "done" ? .completed :
                .failed(message: failure?.0 ?? "Durable submission was not answered: \(response.objectValue?["receipt"]?.jsonString() ?? "unknown")", kind: failure?.1 ?? .provider)
            result = ConversationRunResult(outcome: outcome)
        } catch {
            result = ConversationRunResult(outcome: Task.isCancelled ? .aborted :
                .failed(message: error.localizedDescription, kind: llmFailureKind(error: error)))
        }
        let abort = cancellation.withLock { state -> Task<Void, Never>? in
            let task: Task<Void, Never>? = if case .aborting(let task) = state { task } else { nil }
            state = .settled
            return task
        }
        await abort?.value
        await receiveAgentEvent(.runFinished(result))
        return result
    }

    func recordDurableTurns(_ turns: [Turn]) async throws {
        try await durablePreparation?.value
        guard let route = durableRoute else { throw RuntimeError.bridge("Pi conversation is not attached") }
        _ = try await prepareDurableConversation(configuration: agentConfiguration(client: client, model: model))
        let encoder = JSONEncoder()
        let entries = try turns.map { turn -> JSONValue in
            .object([
                "kind": .string("ox.native.turn"),
                "data": .object(["turn": try JSONDecoder().decode(JSONValue.self, from: encoder.encode(turn))]),
                "model": .array(ConversationProjection.makeWireMessages(from: [turn]).map {
                    DurableMessageCodec.message($0, provider: client.id, profileID: scope.profileID)
                }),
            ])
        }
        _ = try await route.session.runtime.command(.object([
            "action": .string("conversationRecord"), "conversationID": .int(route.conversationID), "entries": .array(entries),
        ]))
    }

    func canonicalMessages() async throws -> [Message] {
        try await durablePreparation?.value
        guard let route = durableRoute else { throw RuntimeError.bridge("Pi conversation is not attached") }
        let result = try await route.session.runtime.command(.object(["action": .string("conversationContext"),
            "conversationID": .int(route.conversationID)]))
        guard let messages = result.objectValue?["messages"]?.arrayValue else { throw RuntimeError.bridge("Invalid Pi conversation context") }
        return try messages.map {
            try DurableMessageCodec.decode($0, scope: scope, fileScope: route.fileScope)
        }
    }
}

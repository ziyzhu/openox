import Foundation
import UniformTypeIdentifiers
import Synchronization

actor DurableAgentHost {
    typealias EventSink = @Sendable (AgentEvent) async -> Void
    private static let outputByteLimit = 128 * 1024
    nonisolated private struct ToolGeneration: Sendable {
        let context: AgentContext
        let assistant: AssistantMessage
        let committedAssistant: AssistantMessage
        let calls: [String: ToolCall]
        let inputs: ProviderFileInputs
    }
    nonisolated private struct ToolHydration: Sendable {
        let id: UUID
        let assistantEntryID: Int
        let task: Task<ToolGeneration, Error>
    }
    nonisolated private struct Binding: Sendable {
        let scope: ProfileScope
        let configuration: AgentConfiguration
        let emit: EventSink
        weak var runtime: DurableRuntime?
        let runtimeProfileID: String
        let logConversation: String
        let fileScope: ProfileScope?
        let isolatedFiles: Bool
        let latency: TurnLatencyTrace?
        let turnID: UUID?
        var context: AgentContext?
        var providerInputs: ProviderFileInputs?
        var toolHydration: ToolHydration?
        var modelAssistant: AssistantMessage?
        var assistant: AssistantMessage?
        var stream = AssistantPartial()
        var calls: [String: ToolCall] = [:]
        var results: [ToolResultMessage] = []
    }
    private var bindings: [Int: Binding] = [:]
    private final class FileCapability: Sendable {
        let owner: Conversation
        let scope: ProfileScope
        let operation: String
        let roots: Set<String>
        let path: String
        let cancelled = Mutex(false)

        init(owner: Conversation, scope: ProfileScope, operation: String, roots: Set<String>, path: String) {
            self.owner = owner
            self.scope = scope
            self.operation = operation
            self.roots = roots
            self.path = path
        }
    }
    private var fileCapabilities: [String: FileCapability] = [:]

    func fileSystem(owner: Conversation, runtime: DurableRuntime, profileID: UUID, operation: String,
                    arguments: JSONValue, mounts: [JSONValue]) async throws -> JSONValue {
        guard fileCapabilities.count < 128 else { throw RuntimeError.bridge("Too many concurrent filesystem capabilities") }
        let capability = UUID().uuidString
        let reference = await owner.durableRoute?.reference
        let state = FileCapability(owner: owner, scope: owner.scope, operation: operation,
            roots: Set(mounts.compactMap { $0.objectValue?["path"]?.stringValue }),
            path: arguments.objectValue?["path"]?.stringValue ?? arguments.objectValue?["from"]?.stringValue ?? "")
        fileCapabilities[capability] = state
        defer { fileCapabilities[capability] = nil }
        return try await withTaskCancellationHandler {
            try Task.checkCancellation()
            let result = try await runtime.command(.object(["action": .string("filesystem"), "profileID": .string(profileID.uuidString),
                "capability": .string(capability), "operation": .string(operation), "arguments": arguments, "fileMounts": .array(mounts),
                "reference": reference?.value ?? .null]))
            try Task.checkCancellation()
            return result
        } onCancel: {
            state.cancelled.withLock { $0 = true }
            Task {
                _ = try? await runtime.command(.object(["action": .string("filesystemAbort"), "capability": .string(capability)]))
            }
        }
    }

    private func fileBackend(_ params: JSONValue) async throws -> JSONValue {
        guard let fields = params.objectValue, let token = fields["capability"]?.stringValue,
              let capability = fileCapabilities[token], !capability.cancelled.withLock({ $0 }),
              StorageRoot.currentScope == capability.scope,
              let path = fields["path"]?.stringValue, let root = path.split(separator: "/").first,
              let operation = fields["op"]?.stringValue,
              capability.roots.contains(String(root)) || (operation == "read" && capability.roots.contains("")),
              fields["to"]?.stringValue.map({ capability.roots.contains(String($0.split(separator: "/").first ?? "")) }) ?? true,
              ["info", "list", "read", "write", "rm", "activate", "mkdir", "move", "copy"].contains(operation) else {
            let fields = params.objectValue
            let capability = fields?["capability"]?.stringValue.flatMap { fileCapabilities[$0] }
            Log.agent.error("Filesystem.capability.rejected known=\(capability != nil) cancelled=\(capability?.cancelled.withLock { $0 } ?? false) scopeMatches=\(capability?.scope == StorageRoot.currentScope) operation=\(fields?["op"]?.stringValue ?? "missing") path=\(fields?["path"]?.stringValue ?? "missing") roots=\(capability?.roots.sorted().joined(separator: ",") ?? "missing")")
            throw RuntimeError.bridge("Filesystem backend capability is expired or outside its scope")
        }
        if operation == "write", !["write", "edit"].contains(capability.operation) {
            throw RuntimeError.bridge("Filesystem capability cannot write")
        }
        if ["rm", "mkdir", "move", "copy"].contains(operation), capability.operation != operation {
            throw RuntimeError.bridge("Filesystem capability cannot \(operation)")
        }
        if operation == "activate", capability.operation != "read" {
            throw RuntimeError.bridge("Filesystem search cannot activate skills")
        }
        if fields["includeImage"]?.boolValue == true, operation != "read" || capability.operation != "read" {
            throw RuntimeError.bridge("Filesystem capability cannot read images")
        }
        try Task.checkCancellation()
        let result: JSONValue
        if capability.roots.contains("services"), root == "services" {
            guard ["info", "list", "read"].contains(operation) else { throw RuntimeError.bridge("Service files are read-only") }
            result = try await capability.owner.serviceFileBackend(operation: operation, path: path, arguments: params, requestedPath: capability.path)
        } else if capability.roots.contains("app"), root == "app" {
            result = try await capability.owner.appFileBackend(operation: operation, path: path, arguments: params,
                requestedOperation: capability.operation, requestedPath: capability.path)
        } else {
            result = try await capability.owner.fileBackend(operation: operation, path: path, arguments: params)
        }
        guard StorageRoot.currentScope == capability.scope, !capability.cancelled.withLock({ $0 }) else {
            throw RuntimeError.bridge("Filesystem backend scope expired during the operation")
        }
        return result
    }

    func bind(conversationID: Int, scope: ProfileScope, configuration: AgentConfiguration, runtime: DurableRuntime,
              runtimeProfileID: String, logConversation: String, fileScope: ProfileScope? = nil, isolatedFiles: Bool, emit: @escaping EventSink) throws {
        guard (0...9_007_199_254_740_991).contains(conversationID), configuration.shouldStopAfterTurn == nil else {
            throw RuntimeError.bridge("Invalid Pi conversation identity or unsupported shouldStopAfterTurn hook")
        }
        let previous = bindings[conversationID]
        if let previous, previous.runtime !== runtime || previous.scope != scope || previous.runtimeProfileID != runtimeProfileID || previous.fileScope != fileScope || previous.isolatedFiles != isolatedFiles {
            throw RuntimeError.bridge("Native conversation cannot change its immutable Profile route")
        }
        previous?.toolHydration?.task.cancel()
        bindings[conversationID] = Binding(scope: scope, configuration: configuration, emit: emit, runtime: runtime,
                                          runtimeProfileID: runtimeProfileID, logConversation: logConversation, fileScope: fileScope, isolatedFiles: isolatedFiles,
                                          latency: LogContext.latency, turnID: LogContext.turnID)
    }

    func unbind(conversationID: Int) { bindings.removeValue(forKey: conversationID)?.toolHydration?.task.cancel() }

    func failure(conversationID: Int) -> (String, LLMFailureKind?)? {
        guard let assistant = bindings[conversationID]?.assistant else { return nil }
        if assistant.stopReason == .aborted { return ("aborted", nil) }
        return assistant.errorMessage.map { ($0, assistant.failureKind) }
    }

    func handle(_ method: String, _ params: JSONValue, stream: @escaping @Sendable (JSONValue) -> Void) async throws -> JSONValue {
        if method == "fileBackend" { return try await fileBackend(params) }
        if method.hasPrefix("background") { return try await background(method, params) }
        guard let fields = params.objectValue, let conversationID = fields["conversationID"]?.intValue,
              let binding = bindings[conversationID], let runtime = binding.runtime else { throw RuntimeError.bridge("Native conversation is not attached") }
        if method != "agentEvents", StorageRoot.currentScope != binding.scope {
            throw RuntimeError.bridge("Native capability belongs to a stale Profile scope; reacquire its runtime")
        }
        let reference = fields["reference"]?.objectValue
        guard reference?["profileID"]?.stringValue == binding.runtimeProfileID,
              reference?["conversationID"]?.intValue == conversationID else {
            throw RuntimeError.bridge("Native capability belongs to another Profile/conversation route")
        }
        return try await LogContext.$conversationID.withValue(binding.logConversation) {
            try await LogContext.$turnID.withValue(binding.turnID) {
                try await LogContext.$latency.withValue(binding.latency) {
                    try await perform(method, fields: fields, conversationID: conversationID, binding: binding, runtime: runtime, stream: stream)
                }
            }
        }
    }

    private func backgroundOwner(_ fields: [String: JSONValue]) async -> Conversation? {
        guard let conversationID = fields["conversationID"]?.intValue, let binding = bindings[conversationID],
              StorageRoot.currentScope == binding.scope,
              fields["reference"]?.objectValue?["profileID"]?.stringValue == binding.runtimeProfileID,
              fields["reference"]?.objectValue?["conversationID"]?.intValue == conversationID,
              let tool = binding.configuration.tools.first(where: { $0 is ConversationTool }) as? ConversationTool else { return nil }
        let conversation = await MainActor.run { tool.conversation }
        guard let conversation, await conversation.acceptsBackgroundRuns,
              await conversation.durableRoute?.conversationID == conversationID else { return nil }
        return conversation
    }

    private func background(_ method: String, _ params: JSONValue) async throws -> JSONValue {
        let fields = params.objectValue ?? [:]
        switch method {
        case "backgroundAvailable":
            return .object(["available": .bool(await backgroundOwner(fields) != nil)])
        case "backgroundChanged":
            if let owner = await backgroundOwner(fields) { await owner.backgroundExecutions.refresh() }
            return .null
        case "backgroundRun":
            guard let owner = await backgroundOwner(fields), let jobID = fields["jobID"]?.stringValue,
                  let purpose = fields["purpose"]?.stringValue, let source = fields["source"]?.stringValue else {
                throw RuntimeError.bridge("Background execution owner is unavailable")
            }
            return await owner.runBackgroundExecution(jobID: jobID, purpose: purpose, source: source)
        default:
            throw RuntimeError.bridge("Native capability unavailable")
        }
    }

    private static func outputDelta(_ event: AssistantEvent) -> String {
        switch event {
        case .textDelta(_, let delta, _), .thinkingDelta(_, let delta, _), .toolCallDelta(_, let delta, _): delta
        default: ""
        }
    }

    private static func endedAtOutputLimit(_ event: AssistantEvent) -> AssistantEvent? {
        switch event {
        case .textDelta(_, _, let partial), .thinkingDelta(_, _, let partial), .toolCallDelta(_, _, let partial):
            var message = partial
            message.stopReason = .length
            return .done(reason: .length, message: message)
        default:
            return nil
        }
    }

    private func perform(_ method: String, fields: [String: JSONValue], conversationID: Int, binding: Binding,
                         runtime: DurableRuntime, stream: @escaping @Sendable (JSONValue) -> Void) async throws -> JSONValue {
        switch method {
        case "agentEvents":
            for event in fields["events"]?.arrayValue ?? [] { try await receive(event, conversationID: conversationID) }
            return .null
        case "nativeModel":
            let config = binding.configuration
            let compaction = fields["purpose"]?.stringValue == "compaction"
            var options = config.streamOptions
            if fields["streamOptions"]?.objectValue?["cacheRetention"]?.stringValue == "none" { options.promptCachePolicy = .disabled }
            if let maxTokens = fields["streamOptions"]?.objectValue?["maxTokens"]?.intValue, maxTokens > 0 { options.maxTokens = maxTokens }
            let inputs = ProviderFileInputs()
            defer { withExtendedLifetime(inputs) {} }
            var messages: [Message] = []
            for value in fields["messages"]?.arrayValue ?? [] {
                messages.append(try await DurableMessageCodec.decodeModel(value, scope: binding.scope,
                    fileScope: binding.fileScope, runtime: runtime, runtimeProfileID: binding.runtimeProfileID, inputs: inputs))
            }
            if !compaction, let transform = config.transformContext {
                messages = await transform(TransformContextRequest(messages: messages, model: config.model))
            }
            try ProviderFileInputs.validate(messages)
            if let error = modelInputCompatibilityError(messages: messages, model: config.model) { throw RuntimeError.bridge(error.message) }
            let systemPrompt = fields["systemPrompt"]?.stringValue
            if !compaction {
                bindings[conversationID]?.toolHydration?.task.cancel()
                bindings[conversationID]?.toolHydration = nil
                bindings[conversationID]?.context = AgentContext(systemPrompt: systemPrompt ?? "", messages: messages, tools: config.tools)
                bindings[conversationID]?.providerInputs = inputs
                bindings[conversationID]?.modelAssistant = nil
            }
            let tools = (fields["tools"]?.arrayValue ?? []).map { value -> ToolSchema in
                let tool = value.objectValue ?? [:]
                return ToolSchema(name: tool["name"]?.stringValue ?? "", description: tool["description"]?.stringValue ?? "",
                                  parameters: tool["parameters"] ?? .object([:]),
                                  strict: config.tools.first(where: { $0.name == tool["name"]?.stringValue })?.strict ?? true)
            }
            binding.latency?.recordModelStarted(compaction: compaction)
            let startedAt = ContinuousClock.now
            var completion: AssistantMessage?
            var milestones: Set<TurnLatencyTrace.Milestone> = []
            var firstTokenMs: Int64?
            func markFirst(_ milestone: TurnLatencyTrace.Milestone) {
                guard milestones.insert(milestone).inserted else { return }
                if milestone == .firstToken { firstTokenMs = TurnLatencyTrace.milliseconds(startedAt.duration(to: .now)) }
                binding.latency?.mark(milestone)
            }
            defer {
                binding.latency?.recordModelCompleted(completion?.usage)
                let durationMs = TurnLatencyTrace.milliseconds(startedAt.duration(to: .now))
                let ttft = firstTokenMs.map(String.init) ?? "n/a"
                let decodeMs = firstTokenMs.map { durationMs - $0 } ?? 0
                let throughput = if let usage = completion?.usage, TurnLatencyTrace.hasUsage(usage), decodeMs > 0 {
                    String(format: "%.1f", Double(usage.output) * 1_000 / Double(decodeMs))
                } else { "n/a" }
                let outcome = completion?.stopReason.rawValue ?? (Task.isCancelled ? "aborted" : "error")
                Log.agent.info("AgentModel.end purpose=\(compaction ? "compaction" : "generation") provider=\(config.client.id) model=\(config.model.id) outcome=\(outcome) durationMs=\(durationMs) ttftMs=\(ttft) tokensPerSecond=\(throughput) \(TurnLatencyTrace.usageDescription(completion?.usage))")
            }
            let response = config.client.stream(model: config.model, systemPrompt: systemPrompt,
                                                messages: messages, tools: config.client.supportsTools(for: config.model) ? tools : [],
                                                options: options)
            let media = inputs.footprint
            Log.agent.info("PiDurable native model start durable=\(conversationID) profile=\(binding.runtimeProfileID) provider=\(config.client.id) model=\(config.model.id) messages=\(messages.count) tools=\(tools.count) mediaFiles=\(media.files) mediaBytes=\(media.bytes)")
            var outputBytes = 0
            for try await received in response {
                try Task.checkCancellation()
                outputBytes += Self.outputDelta(received).utf8.count
                let limited = outputBytes > Self.outputByteLimit ? Self.endedAtOutputLimit(received) : nil
                let event = limited ?? received
                switch event {
                case .textDelta(_, let delta, _) where !delta.isEmpty:
                    markFirst(.firstToken)
                    markFirst(.firstTextReceived)
                case .thinkingDelta(_, let delta, _) where !delta.isEmpty:
                    markFirst(.firstToken)
                    markFirst(.firstThinkingReceived)
                case .toolCallDelta, .toolCallEnd:
                    markFirst(.firstToken)
                case .done(_, let assistant), .failed(_, let assistant):
                    completion = assistant
                default: break
                }
                if !compaction, case .done(_, let assistant) = event {
                    bindings[conversationID]?.modelAssistant = assistant
                    for block in assistant.content {
                        if case .toolCall(let call) = block { bindings[conversationID]?.calls[call.id] = call }
                    }
                }
                stream(DurableMessageCodec.event(event, provider: "ox-native:\(conversationID)"))
                if limited != nil {
                    Log.agent.warning("PiDurable native output limit durable=\(conversationID) provider=\(config.client.id) model=\(config.model.id) bytes=\(outputBytes)")
                    break
                }
            }
            Log.agent.info("PiDurable native model complete durable=\(conversationID) profile=\(binding.runtimeProfileID) provider=\(config.client.id)")
            return .null
        case "nativeTool":
            let binding = binding.toolHydration != nil || binding.context == nil || binding.modelAssistant == nil
                ? try await hydrateToolGeneration(fields, conversationID: conversationID, binding: binding, runtime: runtime) : binding
            guard let name = fields["name"]?.stringValue, let callID = fields["callID"]?.stringValue,
                  let context = binding.context, let assistant = binding.modelAssistant,
                  let generated = binding.calls[callID], generated.name == name,
                  let arguments = fields["arguments"] else {
                throw RuntimeError.bridge("Native tool call does not match its provider generation")
            }
            if let storedCall = fields["toolCall"],
               try DurableMessageCodec.decodeToolCall(storedCall, scope: binding.scope, fileScope: binding.fileScope) != generated {
                throw RuntimeError.bridge("Native tool call does not match its authoritative Pi call")
            }
            var call = generated
            call.arguments = arguments
            try Task.checkCancellation()
            var toolContext = context
            toolContext.messages.append(.assistant(assistant))
            let (message, terminate) = await AgentToolExecutor.execute(call, assistantMessage: assistant, context: toolContext,
                beforeToolCall: binding.configuration.beforeToolCall, afterToolCall: binding.configuration.afterToolCall)
            if terminate, assistant.content.filter({ if case .toolCall = $0 { return true }; return false }).count > 1 {
                throw RuntimeError.bridge("Pi Durable cannot terminate a multi-tool round from one native result; the effect may have completed. Inspect before retrying")
            }
            let profileID = (binding.fileScope ?? binding.scope).profileID
            guard message.transientAttachments.isEmpty || profileID != nil else {
                throw RuntimeError.bridge("Transient media requires a qualified artifact owner")
            }
            var content = DurableMessageCodec.blocks(message.content, profileID: binding.scope.profileID)
            do {
                for attachment in message.transientAttachments {
                    let suffix = UTType(mimeType: attachment.mimeType)?.preferredFilenameExtension ?? "bin"
                    let filename = "media-\(UUID().uuidString).\(suffix)"
                    let publication: JSONValue
                    if let reference = attachment.reference {
                        publication = try await runtime.command(.object(["action": .string("fileStat"), "path": .string(reference)]))
                    } else {
                        publication = try await runtime.publishFile(data: attachment.data, filename: filename, reference: fields["reference"])
                    }
                    guard let receipt = publication.objectValue?["file"], receipt != .null else { throw RuntimeError.bridge("Attachment file unavailable") }
                    content.append(try DurableMessageCodec.transientReference(attachment, receipt: receipt, profileID: profileID!))
                }
            } catch {
                Log.agent.error("PiDurable media publication failed durable=\(conversationID) call=\(callID)", error: error)
                throw RuntimeError.bridge("Native tool completed but its media could not be committed: \(error.localizedDescription). Inspect before retrying")
            }
            var value: [String: JSONValue] = ["content": .array(content), "isError": .bool(message.isError),
                                             "details": .string(try DurableMessageCodec.toolDetails(message))]
            if terminate { value["control"] = .object(["terminate": .bool(true)]) }
            return .object(value)
        default:
            throw RuntimeError.bridge("Native capability unavailable")
        }
    }

    private func hydrateToolGeneration(_ fields: [String: JSONValue], conversationID: Int, binding: Binding, runtime: DurableRuntime) async throws -> Binding {
        guard let entryID = fields["assistantEntryID"]?.intValue, (0...9_007_199_254_740_991).contains(entryID),
              let current = bindings[conversationID] else { throw RuntimeError.bridge("Missing authoritative Pi tool generation") }
        let hydration: ToolHydration
        if let existing = current.toolHydration {
            guard existing.assistantEntryID == entryID else { throw RuntimeError.bridge("Overlapping Pi tool generation recovery") }
            hydration = existing
        } else {
            let id = UUID()
            hydration = ToolHydration(id: id, assistantEntryID: entryID, task: Task {
                let generation = try await self.readToolGeneration(fields, binding: binding, runtime: runtime)
                try await self.presentToolGeneration(generation, conversationID: conversationID, hydrationID: id, assistantEntryID: entryID, scope: binding.scope)
                return generation
            })
            bindings[conversationID]?.toolHydration = hydration
        }
        _ = try await hydration.task.value
        try Task.checkCancellation()
        guard let restored = bindings[conversationID], restored.toolHydration?.id == hydration.id, StorageRoot.currentScope == binding.scope else {
            throw RuntimeError.bridge("Native tool recovery belongs to a stale conversation binding")
        }
        return restored
    }

    private func presentToolGeneration(_ generation: ToolGeneration, conversationID: Int, hydrationID: UUID, assistantEntryID: Int, scope: ProfileScope) async throws {
        try Task.checkCancellation()
        guard var binding = bindings[conversationID], binding.toolHydration?.id == hydrationID, StorageRoot.currentScope == scope else {
            throw RuntimeError.bridge("Recovered generation belongs to a stale conversation binding")
        }
        binding.context = generation.context
        binding.modelAssistant = generation.assistant
        binding.assistant = generation.committedAssistant
        binding.calls = generation.calls
        binding.providerInputs = generation.inputs
        bindings[conversationID] = binding
        guard let owner = binding.configuration.tools.first(where: { $0 is ConversationTool }) as? ConversationTool,
              let conversation = owner.conversation else { throw RuntimeError.bridge("Recovered tool conversation is no longer available") }
        await conversation.presentDurableToolAssistant(generation.committedAssistant)
        let media = generation.inputs.footprint
        Log.agent.info("PiDurable native tool generation restored durable=\(conversationID) assistantEntry=\(assistantEntryID) mediaFiles=\(media.files) mediaBytes=\(media.bytes) presentation=committed")
    }

    private func readToolGeneration(_ fields: [String: JSONValue], binding: Binding, runtime: DurableRuntime) async throws -> ToolGeneration {
        guard let values = fields["contextMessages"]?.arrayValue, let value = fields["assistant"],
              let systemPrompt = fields["systemPrompt"]?.stringValue, let tools = fields["tools"]?.arrayValue,
              let storedCall = fields["toolCall"], let callID = fields["callID"]?.stringValue,
              let name = fields["name"]?.stringValue, let arguments = fields["arguments"],
              tools.contains(where: { $0.objectValue?["name"]?.stringValue == name }),
              case .assistant(let actual) = try DurableMessageCodec.decode(value, scope: binding.scope, fileScope: binding.fileScope) else {
            throw RuntimeError.bridge("Missing authoritative Pi assistant, context, or positional tool set")
        }
        let calls = actual.content.compactMap { block -> ToolCall? in
            if case .toolCall(let call) = block { return call }
            return nil
        }
        let call = try DurableMessageCodec.decodeToolCall(storedCall, scope: binding.scope, fileScope: binding.fileScope)
        guard Set(calls.map(\.id)).count == calls.count, calls.contains(call), call.id == callID, call.name == name, call.arguments == arguments else {
            throw RuntimeError.bridge("Recovered native tool does not match its actual Pi assistant")
        }
        let inputs = ProviderFileInputs()
        var messages: [Message] = []
        for message in values {
            try Task.checkCancellation()
            messages.append(try await DurableMessageCodec.decodeModel(message, scope: binding.scope, fileScope: binding.fileScope,
                runtime: runtime, runtimeProfileID: binding.runtimeProfileID, inputs: inputs))
        }
        guard case .assistant(let assistant) = try await DurableMessageCodec.decodeModel(value, scope: binding.scope, fileScope: binding.fileScope,
            runtime: runtime, runtimeProfileID: binding.runtimeProfileID, inputs: inputs) else {
            throw RuntimeError.bridge("Recovered Pi message is not an assistant")
        }
        try ProviderFileInputs.validate(messages + [.assistant(assistant)])
        return ToolGeneration(context: AgentContext(systemPrompt: systemPrompt, messages: messages, tools: binding.configuration.tools),
                              assistant: assistant, committedAssistant: actual, calls: Dictionary(uniqueKeysWithValues: calls.map { ($0.id, $0) }), inputs: inputs)
    }

    private func receive(_ event: JSONValue, conversationID: Int) async throws {
        guard let fields = event.objectValue, let type = fields["type"]?.stringValue, var binding = bindings[conversationID] else { return }
        var events: [AgentEvent] = []
        switch type {
        case "run_start":
            binding.latency?.mark(.agentStarted)
            events = [.runStarted(turnID: binding.turnID)]
        case "turn_start":
            binding.assistant = nil
            binding.results = []
            binding.stream.reset()
            events = [.generationStarted(model: binding.configuration.model.id, turnID: binding.turnID)]
        case "message_start":
            if let value = fields["message"], value.objectValue?["role"]?.stringValue != "system" {
                let message = try DurableMessageCodec.decode(value, scope: binding.scope, fileScope: binding.fileScope)
                events = [.messageStart(message)]
                if case .assistant(let assistant) = message {
                    binding.stream.message = assistant
                    events += binding.stream.reasoningEvents(assistant, completed: false)
                    events.append(.messageUpdate(assistant, event: .start(partial: assistant)))
                }
            }
        case "message_update":
            if let value = fields["partial"] {
                if case .assistant(let partial) = try DurableMessageCodec.decode(value, scope: binding.scope, fileScope: binding.fileScope) {
                    binding.stream.message = partial
                    events = binding.stream.reasoningEvents(partial, completed: false)
                    events.append(.messageUpdate(partial, event: .start(partial: partial)))
                }
            } else {
                let updates = binding.stream.applyDeltas(fields["changes"]?.arrayValue ?? [])
                if let partial = binding.stream.message {
                    events = binding.stream.reasoningEvents(partial, completed: false) + updates.map { .messageUpdate(partial, event: $0) }
                }
            }
        case "message_end":
            if let value = fields["entry"]?.objectValue?["model"]?.arrayValue?.first, value.objectValue?["role"]?.stringValue != "system" {
                let message = try DurableMessageCodec.decode(value, scope: binding.scope, fileScope: binding.fileScope)
                if case .assistant(let assistant) = message {
                    binding.assistant = assistant
                    binding.stream.message = nil
                    events += binding.stream.reasoningEvents(assistant, completed: true)
                    for block in assistant.content {
                        if case .toolCall(let call) = block { binding.calls[call.id] = call }
                    }
                }
                events.append(.messageEnd(message))
            }
        case "tool_execution_start":
            let id = fields["toolCallId"]?.stringValue ?? ""
            let call = binding.calls[id] ?? ToolCall(id: id, name: fields["toolName"]?.stringValue ?? "", arguments: fields["args"] ?? .object([:]))
            binding.calls[id] = call
            binding.latency?.recordCallStarted(id: id, name: call.name, kind: .tool)
            events = [.toolExecutionStart(toolCall: call)]
        case "tool_execution_end":
            if let id = fields["toolCallId"]?.stringValue, let call = binding.calls.removeValue(forKey: id),
               let value = fields["entry"]?.objectValue?["model"]?.arrayValue?.first,
               case .toolResult(let result) = try DurableMessageCodec.decode(value, scope: binding.scope, fileScope: binding.fileScope) {
                binding.results.append(result)
                binding.latency?.recordCallCompleted(id: id, failed: result.isError)
                events = [.toolExecutionEnd(toolCall: call, result: result)]
            }
        case "turn_end":
            if let assistant = binding.assistant { events = [.generationFinished(message: assistant, toolResults: binding.results)] }
            binding.toolHydration?.task.cancel()
            binding.toolHydration = nil
            binding.context = nil
            binding.providerInputs = nil
            binding.modelAssistant = nil
        default: break
        }
        bindings[conversationID] = binding
        for event in events { await binding.emit(event) }
    }
}

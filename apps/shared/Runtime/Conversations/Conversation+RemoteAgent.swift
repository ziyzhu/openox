import Foundation
import UniformTypeIdentifiers

extension Conversation {
    var remoteAgentName: String? {
        remoteAgent.map { RemoteAgentDirectory.shared.displayName(for: $0.endpoint) }
    }

    var remoteModelName: String? {
        remoteAgent.flatMap { RemoteAgentDirectory.shared.modelName($0.model, endpoint: $0.endpoint) }
    }

    var contextWindow: Int? {
        guard let remoteAgent else { return model.maxContext }
        return RemoteAgentDirectory.shared.model(remoteAgent.model, endpoint: remoteAgent.endpoint)?.contextWindow
    }

    var latestContextFill: ConversationUsage.ContextFill? {
        for case let .agent(turn, _) in turns.reversed() {
            for generation in turn.generations.reversed() {
                guard let input = generation.assistantMessage?.usage.input, input > 0 else { continue }
                guard let limit = contextWindow, limit > 0 else { return nil }
                return ConversationUsage.ContextFill(used: input, limit: limit)
            }
        }
        return nil
    }

    var remoteThinkingLevel: String? {
        remoteAgent.flatMap { $0.thinkingLevel ?? RemoteAgentDirectory.shared.defaultThinkingLevels[$0.endpoint] }
    }

    var remoteLinkLabel: String? {
        guard let presentedRemoteLink, let name = remoteAgentName else { return nil }
        return switch presentedRemoteLink {
        case .connecting: String(localized: "Connecting to \(name)…")
        case .reconnecting: String(localized: "Reconnecting to \(name)…")
        case .catchingUp: String(localized: "Catching up…")
        }
    }

    var canChangeAgent: Bool { transcript.isEmpty && queuedMessages.isEmpty && !isBusy && !isTemporary }

    @discardableResult
    func selectAgent(_ endpoint: URL?) -> Bool {
        guard canChangeAgent || remoteAgent?.endpoint == endpoint else { return false }
        guard remoteAgent?.endpoint != endpoint else { return true }
        remoteAgent = endpoint.map { RemoteAgentBinding(endpoint: $0, model: RemoteAgentDirectory.shared.newConversationModel(for: $0)) }
        Log.session.info("Conversation.agent selected id=\(id) agent=\(endpoint?.absoluteString ?? "local")")
        return true
    }

    func adoptDefaultRemoteModel() {
        guard canChangeAgent, var binding = remoteAgent, binding.conversationID == nil else { return }
        let model = RemoteAgentDirectory.shared.newConversationModel(for: binding.endpoint)
        guard binding.model != model else { return }
        binding.model = model
        binding.thinkingLevel = nil
        remoteAgent = binding
        Log.session.info("Conversation.agent default model id=\(id) model=\(model?.id ?? "default")")
    }

    func selectRemoteModel(_ model: RemoteAgentModel) {
        updateRemoteSelection(model: model, thinking: nil)
    }

    func selectRemoteThinking(_ level: String) {
        updateRemoteSelection(model: nil, thinking: level)
    }

    private func updateRemoteSelection(model: RemoteAgentModel?, thinking: String?) {
        guard let previous = remoteAgent else { return }
        var binding = previous
        if let model { binding.model = model.reference }
        if let thinking { binding.thinkingLevel = thinking }
        if let model, let level = binding.thinkingLevel, !model.thinkingLevels.contains(level) {
            binding.thinkingLevel = Self.clampedThinkingLevel(level, to: model.thinkingLevels)
        }
        guard binding.model != previous.model || binding.thinkingLevel != previous.thinkingLevel else { return }
        remoteAgent = binding
        Log.session.info("Conversation.agent selection id=\(id) model=\(binding.model?.id ?? "default") thinking=\(binding.thinkingLevel ?? "default")")
    }

    private func applyRemoteSelection(client: RemoteAgentClient, conversationID: String) async throws {
        guard let binding = remoteAgent else { return }
        let wanted = RemoteAgentSelection(model: binding.model, thinking: binding.thinkingLevel)
        let current = client.appliedSelection(conversationID)
        guard current != wanted else { return }
        client.markApplied(nil, for: conversationID)
        if let model = binding.model, current?.model != model || binding.thinkingLevel != nil {
            _ = try await client.call("conversations.setModel", .object([
                "id": .string(conversationID), "provider": .string(model.provider), "model": .string(model.id),
            ]))
        }
        if let level = binding.thinkingLevel {
            _ = try await client.call("conversations.setThinking", .object(["id": .string(conversationID), "level": .string(level)]))
        }
        client.markApplied(wanted, for: conversationID)
        Log.session.info("Conversation.remote applied id=\(id) model=\(binding.model?.id ?? "default") thinking=\(binding.thinkingLevel ?? "default")")
    }

    func forkRemote(through turns: [Turn]) async throws -> RemoteAgentBinding {
        guard let binding = remoteAgent, let conversationID = binding.conversationID else {
            throw RuntimeError.bridge(String(localized: "This conversation hasn't reached the agent yet."))
        }
        let reply = turns.reversed().lazy.compactMap { turn -> AssistantMessage? in
            guard case .agent(let agent, _) = turn else { return nil }
            return agent.generations.last(where: { $0.assistantMessage != nil })?.assistantMessage
        }.first
        guard let reply else { throw RuntimeError.bridge(String(localized: "There's no reply to branch from yet.")) }
        let through = Int((reply.timestamp.timeIntervalSince1970 * 1000).rounded())
        let forked: [String: JSONValue]
        do {
            forked = try await RemoteAgentDirectory.shared.client(for: binding.endpoint).call("conversations.fork", .object([
                "id": .string(conversationID), "through": .int(through),
            ]), timeout: .seconds(30)).objectValue ?? [:]
        } catch RemoteAgentError.remote(_, code: -32601) {
            throw RuntimeError.bridge(String(localized: "Update ox on \(remoteAgentName ?? binding.endpoint.host() ?? "the agent's machine") to branch this conversation."))
        }
        guard let forkID = forked["id"]?.stringValue else { throw RemoteAgentError.invalidResponse("conversations.fork") }
        var next = binding
        next.conversationID = forkID
        next.cwd = forked["cwd"]?.stringValue ?? binding.cwd
        next.lastSeq = nil
        next.detached = nil
        Log.session.info("Conversation.remote forked id=\(id) conversation=\(conversationID) fork=\(forkID)")
        return next
    }

    static func clampedThinkingLevel(_ level: String, to levels: [String]) -> String? {
        let order = ["off", "minimal", "low", "medium", "high", "xhigh", "max"]
        guard let requested = order.firstIndex(of: level) else { return levels.first }
        return order[requested...].first(where: levels.contains) ?? order[..<requested].last(where: levels.contains)
    }

    func submitRemote(_ input: ConversationInput, configuration: AgentConfiguration, binding: RemoteAgentBinding, resending: Bool,
                      background: Bool = false) async throws -> ConversationRunResult {
        if !resending, !background { await recordRemoteTurns(.request) }
        await receiveAgentEvent(.runStarted(turnID: nil))
        return await runRemote(binding, configuration: configuration, turnState: input.turnState, start: .send(input))
    }

    func resumeRemoteRun() {
        guard let binding = remoteAgent, let conversationID = binding.conversationID, let since = binding.lastSeq else { return }
        let detached = binding.detached == true
        guard detached || { if case .user? = turns.last { true } else { false } }() else { return }
        Log.session.info("Conversation.remote resume id=\(id) conversation=\(conversationID) since=\(since) detached=\(detached)")
        resumeRun("remote=\(conversationID)") {
            await self.runRemote(binding, configuration: self.agentConfiguration(client: self.client, model: self.model),
                                 turnState: await self.promptTurnState(), start: .attach(conversationID, since: since))
        }
    }

    private func runRemote(_ binding: RemoteAgentBinding, configuration: AgentConfiguration, turnState: JSONValue?,
                           start: RemoteStart) async -> ConversationRunResult {
        let session = RemoteSession(client: RemoteAgentDirectory.shared.client(for: binding.endpoint), conversationID: start.conversationID)
        let work = Task { @MainActor in
            let result = await self.driveRemote(session, binding: binding, configuration: configuration, turnState: turnState, start: start)
            session.settle(result)
            return result
        }
        session.work = work
        remoteSession = session
        let result = await withTaskCancellationHandler {
            await session.result()
        } onCancel: {
            Task { @MainActor in await session.requestStop() }
        }
        returnSteers(reason: "runEnded")
        setRemoteLink(nil)
        if remoteSession === session { remoteSession = nil }
        guard session.phase != .detached else {
            if let conversationID = session.conversationID, remoteAgent?.conversationID == conversationID { remoteAgent?.detached = true }
            Log.session.info("Conversation.remote detached id=\(id) conversation=\(session.conversationID ?? "unsent")")
            await receiveAgentEvent(.runFinished(result))
            return result
        }
        if remoteAgent?.detached != nil { remoteAgent?.detached = nil }
        return await finishRemote(result)
    }

    private func driveRemote(_ session: RemoteSession, binding: RemoteAgentBinding, configuration: AgentConfiguration,
                             turnState: JSONValue?, start: RemoteStart) async -> ConversationRunResult {
        let client = session.client
        do {
            session.context = try await remoteContext(configuration: configuration, turnState: turnState)
            session.tools = Self.remoteTools(configuration.tools)
            var since: Int?
            switch start {
            case .send:
                setRemoteLink(.connecting)
                let conversationID = try await prepareRemote(binding, session: session)
                setRemoteLink(nil)
                guard session.phase == .running else { return ConversationRunResult(outcome: .aborted) }
                session.conversationID = conversationID
            case .attach(_, let seq):
                since = seq
            }
            guard let conversationID = session.conversationID else { return ConversationRunResult(outcome: .aborted) }
            let inbound = client.inbound(for: conversationID)
            if case .send(let input) = start {
                since = client.latestSeq(conversationID) ?? binding.lastSeq
                if let since, remoteAgent?.conversationID == conversationID { remoteAgent?.lastSeq = since }
                var request = try await remoteMessage(input, client: client, conversationID: conversationID)
                request["id"] = .string(conversationID)
                request["context"] = session.context
                request["messageId"] = .string(UUID().uuidString)
                if session.joinsRunningTurn { request["delivery"] = .string("steer") }
                session.undelivered = .object(request)
            }
            client.setToolHandler({ [weak self] params in
                await self?.callRemoteTool(params, tools: configuration.tools, client: client) ?? Self.remoteToolFailure("Ox conversation closed")
            }, for: conversationID)
            defer { client.setToolHandler(nil, for: conversationID) }
            let events = RemoteAgentEvents(scope: scope, model: binding.model?.id ?? model.id)
            let attach = session.undelivered == nil
            if !attach { Log.session.info("Conversation.remote send id=\(id) agent=\(binding.endpoint.absoluteString) conversation=\(conversationID)") }
            return await consumeRemote(inbound, events: events, session: session, since: since, attach: attach)
        } catch {
            return session.phase == .running ? remoteFailure(error) : ConversationRunResult(outcome: .aborted)
        }
    }

    private func deliverRemote(_ session: RemoteSession) async -> ConversationRunResult? {
        guard let message = session.undelivered else { return nil }
        guard session.phase == .running else { return ConversationRunResult(outcome: .aborted) }
        do {
            let sent = try await session.client.call("conversations.send", message)
            session.undelivered = nil
            let disposition = sent.objectValue?["disposition"]?.stringValue
            if message.objectValue?["delivery"]?.stringValue == "steer" {
                Log.session.info("Conversation.remote join id=\(id) disposition=\(disposition ?? "unknown")")
                if disposition == "idle" { return await promptRemote(message, session: session) }
                if disposition == "queued" { session.joining = message }
            }
            return disposition == "handled" ? ConversationRunResult(outcome: .completed) : nil
        } catch RemoteAgentError.disconnected(let reason) where session.phase == .running {
            Log.session.info("Conversation.remote send deferred id=\(id) reason=\(LogPrivacy.text(reason, limit: 200))")
            return nil
        } catch {
            return session.phase == .running ? remoteFailure(error) : ConversationRunResult(outcome: .aborted)
        }
    }

    private func promptRemote(_ message: JSONValue, session: RemoteSession) async -> ConversationRunResult? {
        guard var request = message.objectValue else { return nil }
        request["delivery"] = nil
        request["messageId"] = .string(UUID().uuidString)
        session.joining = nil
        session.undelivered = .object(request)
        return await deliverRemote(session)
    }

    private func finishRemote(_ result: ConversationRunResult) async -> ConversationRunResult {
        Log.session.info("Conversation.remote finished id=\(id) outcome=\(result.errorMessage ?? "completed")")
        await receiveAgentEvent(.runFinished(result))
        await recordRemoteTurns(isReviewingBackgroundResult ? .background : .reply)
        return result
    }

    private static var remoteEndedAway: String {
        String(localized: "The agent finished or restarted while Ox was away, so the end of this reply couldn't be shown. Send a message to continue.")
    }

    private static func remoteTools(_ tools: [any AgentTool]) -> JSONValue {
        .array(tools.map { .object(["name": .string($0.name), "description": .string($0.description), "parameters": $0.parameters]) })
    }

    func recordRemoteTurns(_ part: RemoteTurnRecord) async {
        guard let start = turns.lastIndex(where: { if case .user = $0 { true } else { false } }) else { return }
        let recorded = switch part {
        case .request: [turns[start]]
        case .reply: Array(turns[(start + 1)...])
        case .background: hasSilentBackgroundTurn ? [] : Array(turns.suffix(1))
        }
        guard !recorded.isEmpty else { return }
        do {
            try await Task { try await recordDurableTurns(recorded) }.value
            Log.session.info("Conversation.remote recorded id=\(id) part=\(part) turns=\(recorded.count)")
        } catch {
            Log.session.error("Conversation.remote record failed id=\(id) part=\(part)", error: error)
        }
    }

    private func prepareRemote(_ binding: RemoteAgentBinding, session: RemoteSession) async throws -> String {
        var binding = binding
        var attempt = 0
        while true {
            attempt += 1
            do {
                let conversationID = try await openRemote(binding, session: session)
                try await applyRemoteSelection(client: session.client, conversationID: conversationID)
                await session.client.deliverStop(conversationID)
                guard !session.client.hasPendingStop(conversationID), session.client.isOpen(conversationID) else {
                    throw RemoteAgentError.disconnected("The agent hasn't confirmed the last stop")
                }
                session.reachedAgent()
                return conversationID
            } catch RemoteAgentError.disconnected(let reason) where session.phase == .running {
                Log.session.info("Conversation.remote prepare retry id=\(id) attempt=\(attempt) reason=\(LogPrivacy.text(reason, limit: 200))")
                guard await session.awaitRetry() else { throw RemoteAgentError.timedOut(reason) }
                binding = remoteAgent ?? binding
            }
        }
    }

    private func openRemote(_ binding: RemoteAgentBinding, session: RemoteSession) async throws -> String {
        let client = session.client
        let context = session.context
        let tools = session.tools
        if let conversationID = binding.conversationID {
            guard !client.isOpen(conversationID) else { return conversationID }
            var request: [String: JSONValue] = [
                "id": .string(conversationID), "context": context, "tools": tools, "runningToolCalls": client.runningToolCalls(conversationID),
                "omitMessages": .bool(true),
            ]
            request["profileEndpoint"] = ProfileServer.current?.endpoint.map(JSONValue.string)
            let opened = try await client.call("conversations.open", .object(request)).objectValue ?? [:]
            client.markOpen(conversationID, seq: opened["seq"]?.intValue ?? binding.lastSeq ?? 0)
            session.joinsRunningTurn = opened["state"]?.stringValue == "running"
            client.markApplied(Self.remoteSelection(opened), for: conversationID)
            return conversationID
        }
        var request: [String: JSONValue] = ["context": context, "tools": tools]
        if let folder = binding.folder { request["cwd"] = .string(folder) }
        if let model = binding.model { request["model"] = .object(["provider": .string(model.provider), "id": .string(model.id)]) }
        if let thinkingLevel = binding.thinkingLevel { request["thinkingLevel"] = .string(thinkingLevel) }
        request["profileEndpoint"] = ProfileServer.current?.endpoint.map(JSONValue.string)
        let created = try await client.call("conversations.new", .object(request)).objectValue ?? [:]
        guard let conversationID = created["id"]?.stringValue else { throw RemoteAgentError.invalidResponse("conversations.new") }
        guard session.phase == .running else {
            Log.session.info("Conversation.remote created after stop id=\(id) conversation=\(conversationID)")
            throw CancellationError()
        }
        client.markOpen(conversationID, seq: 0)
        client.markApplied(RemoteAgentSelection(model: binding.model, thinking: binding.thinkingLevel), for: conversationID)
        var next = binding
        next.conversationID = conversationID
        next.cwd = created["cwd"]?.stringValue
        if next.model == nil, let model = created["model"]?.objectValue, let provider = model["provider"]?.stringValue, let id = model["id"]?.stringValue {
            next.model = AgentModelReference(provider: provider, id: id)
        }
        remoteAgent = next
        Log.session.info("Conversation.remote created id=\(id) conversation=\(conversationID) cwd=\(next.cwd == nil ? "unknown" : "reported")")
        return conversationID
    }

    private static func remoteSelection(_ opened: [String: JSONValue]) -> RemoteAgentSelection {
        let model = opened["model"]?.objectValue
        let reference = model?["provider"]?.stringValue.flatMap { provider in
            model?["id"]?.stringValue.map { AgentModelReference(provider: provider, id: $0) }
        }
        return RemoteAgentSelection(model: reference, thinking: opened["thinkingLevel"]?.stringValue)
    }

    private func remoteContext(configuration: AgentConfiguration, turnState: JSONValue?) async throws -> JSONValue {
        try await durablePreparation?.value
        guard let route = durableRoute else { throw RuntimeError.bridge("Conversation storage is not ready") }
        let value = try await route.session.runtime.command(.object([
            "action": .string("composeContext"), "promptState": configuration.promptState,
            "turnState": turnState ?? .object([:]), "conversationID": .int(route.conversationID),
        ]))
        let sections = (value.objectValue?["sections"]?.objectValue ?? [:]).reduce(into: [String: JSONValue]()) { $0["ox_\($1.key)"] = $1.value }
        return .object(["sections": .object(sections)])
    }

    private func remoteMessage(_ input: ConversationInput, client: RemoteAgentClient, conversationID: String) async throws -> [String: JSONValue] {
        var texts: [String] = []
        var images: [JSONValue] = []
        for case .user(let message) in input.messages {
            for block in message.content {
                switch block {
                case .text(let text): texts.append(text.text)
                case .attachment(let file):
                    if UTType(file.typeIdentifier)?.conforms(to: .image) == true, let data = try? Data(contentsOf: file.fileURL) {
                        images.append(.object(["data": .string(data.base64EncodedString()), "mimeType": .string(file.mimeType)]))
                    } else if let copy = await remoteCopyNote(file, client: client, conversationID: conversationID) {
                        texts.append("[Attached file: \(file.userFacingName). \(copy)]")
                    } else {
                        texts.append("[Attached file: \(file.userFacingName)]")
                    }
                case .thinking, .toolCall: continue
                }
            }
        }
        var request: [String: JSONValue] = ["text": .string(texts.joined(separator: "\n\n"))]
        if !images.isEmpty { request["images"] = .array(images) }
        return request
    }

    func steerRemote(_ input: ConversationInput, submissionID: SubmissionID, session: RemoteSession) async {
        guard let conversationID = session.conversationID else {
            returnSteer(submissionID, reason: "unsent")
            return
        }
        do {
            var request = try await remoteMessage(input, client: session.client, conversationID: conversationID)
            guard isSendingSteer(submissionID), session.acceptsSteer else { return }
            request["id"] = .string(conversationID)
            request["delivery"] = .string("steer")
            request["steerId"] = .string(submissionID.rawValue.uuidString)
            let sent = try await session.client.call("conversations.send", .object(request))
            let disposition = sent.objectValue?["disposition"]?.stringValue ?? "unknown"
            Log.session.info("Conversation.remote steer id=\(id) conversation=\(conversationID) submission=\(submissionID.rawValue) disposition=\(disposition)")
            if disposition == "queued" { acceptSteer(submissionID) } else { returnSteer(submissionID, reason: disposition) }
        } catch {
            returnSteer(submissionID, reason: LogPrivacy.text(error.localizedDescription, limit: 200))
        }
    }

    func unsteerRemote(_ submissionIDs: [SubmissionID], client: RemoteAgentClient, conversationID: String) async -> Set<SubmissionID>? {
        do {
            let result = try await client.call("conversations.unsteer", .object([
                "id": .string(conversationID), "steerIds": .array(submissionIDs.map { .string($0.rawValue.uuidString) }),
            ]))
            let withdrawn = Set((result.objectValue?["withdrawn"]?.arrayValue ?? []).compactMap { $0.stringValue.flatMap(UUID.init(uuidString:)).map(SubmissionID.init) })
            Log.session.info("Conversation.remote unsteer id=\(id) conversation=\(conversationID) requested=\(submissionIDs.count) withdrawn=\(withdrawn.count)")
            return withdrawn
        } catch {
            Log.session.error("Conversation.remote unsteer failed id=\(id) conversation=\(conversationID) requested=\(submissionIDs.count)", error: error)
            return nil
        }
    }

    private func consumeRemote(_ inbound: AsyncStream<RemoteAgentInbound>, events: RemoteAgentEvents,
                               session: RemoteSession, since: Int?, attach: Bool) async -> ConversationRunResult {
        guard let conversationID = session.conversationID else { return ConversationRunResult(outcome: .aborted) }
        let client = session.client
        var events = events
        var invocations: [String: (execution: StepID, invocation: UUID)] = [:]
        var prompts: Set<String> = []
        var promptSeen = false
        var heldGeneration: AgentEvent?
        var lastSeq = since
        var resyncedFrom: Int?
        defer { if let lastSeq, remoteAgent?.conversationID == conversationID { remoteAgent?.lastSeq = lastSeq } }
        if attach {
            setRemoteLink(.connecting)
            if let result = await attachRemote(session, lastSeq: &lastSeq) { return result }
        } else if let result = await deliverRemote(session) {
            return result
        }
        for await message in inbound {
            if session.phase == .stopping {
                guard remoteSession == nil || remoteSession === session else {
                    Log.session.info("Conversation.remote stop drain superseded id=\(id) conversation=\(conversationID)")
                    return ConversationRunResult(outcome: .aborted)
                }
                if case .prompt = message { continue }
                guard case .event(let value, let seq) = message else { return ConversationRunResult(outcome: .aborted) }
                if let seq {
                    guard seq > (lastSeq ?? 0) else { continue }
                    lastSeq = seq
                }
                recordRemoteRepository(value)
                if value.objectValue?["type"]?.stringValue == "agent_start" { Task { await client.stop(conversationID) } }
                if case .settled = events.receive(value).1 {
                    Log.session.info("Conversation.remote stop settled id=\(id) conversation=\(conversationID)")
                    return ConversationRunResult(outcome: .aborted)
                }
                continue
            }
            switch message {
            case .event(let value, let seq):
                if let seq {
                    guard seq > (lastSeq ?? 0) else { continue }
                    if let last = lastSeq, seq > last + 1 {
                        guard resyncedFrom != last else { continue }
                        resyncedFrom = last
                        Log.session.warning("Conversation.remote gap id=\(id) conversation=\(conversationID) after=\(last) next=\(seq)")
                        if let result = await attachRemote(session, lastSeq: &lastSeq) { return result }
                        continue
                    }
                    lastSeq = seq
                    if case .catchingUp(let through) = remoteLink, seq >= through { setRemoteLink(nil) }
                }
                recordRemoteRepository(value)
                let adopted = await adoptRemoteImages(value, into: &events)
                let (agentEvents, progress) = events.receive(adopted)
                for event in agentEvents {
                    guard session.phase == .running else { break }
                    if case .messageStart(.user) = event {
                        let isPrompt = attach ? events.lastAssistant == nil : !promptSeen
                        promptSeen = true
                        session.joining = nil
                        if !isPrompt { await deliverSteer() }
                    }
                    if let held = heldGeneration {
                        heldGeneration = nil
                        await receiveAgentEvent(held)
                    }
                    if case .generationStarted = event, hasPendingSteer {
                        heldGeneration = event
                        continue
                    }
                    presentRemoteTool(event, invocations: &invocations)
                    await receiveAgentEvent(event)
                }
                if case .settled(let aborted) = progress {
                    if aborted || session.phase == .stopping { return ConversationRunResult(outcome: .aborted) }
                    if let message = session.joining {
                        Log.session.info("Conversation.remote join missed id=\(id) conversation=\(conversationID)")
                        if let result = await promptRemote(message, session: session) { return result }
                        continue
                    }
                    if let assistant = events.lastAssistant, assistant.stopReason == .error {
                        return remoteModelFailure(assistant)
                    }
                    return ConversationRunResult(outcome: .completed)
                }
            case .prompt(let params):
                guard let promptID = params.objectValue?["promptId"]?.stringValue, prompts.insert(promptID).inserted else { continue }
                Task { await answerRemotePrompt(params, client: client, conversationID: conversationID) }
            case .changed(let params):
                guard params.objectValue?["state"]?.stringValue == "exited" else { continue }
                if session.phase == .stopping { return ConversationRunResult(outcome: .aborted) }
                return ConversationRunResult(outcome: .failed(message: params.objectValue?["error"]?.stringValue ?? "The agent process exited", kind: .provider))
            case .disconnected:
                guard !client.isOpen(conversationID) else { continue }
                setRemoteLink(.reconnecting)
                if let result = await attachRemote(session, lastSeq: &lastSeq) { return result }
            }
        }
        return ConversationRunResult(outcome: .aborted)
    }

    private func presentRemoteTool(_ event: AgentEvent, invocations: inout [String: (execution: StepID, invocation: UUID)]) {
        switch event {
        case .toolExecutionStart(let call) where !configurationToolNames.contains(call.name):
            let execution = beginExecution(source: "")
            let invocation = Execution.$currentID.withValue(execution) {
                appendInvocation(name: call.name, purpose: Self.remoteToolPurpose(call), args: call.arguments)
            }
            invocations[call.id] = (execution, invocation)
        case .toolExecutionEnd(let call, let result):
            guard let started = invocations.removeValue(forKey: call.id) else { return }
            let text = result.content.compactMap { if case .text(let text) = $0 { text.text } else { nil } }.joined(separator: "\n")
            Execution.$currentID.withValue(started.execution) {
                for case .attachment(let file) in result.content { attachMedia(file) }
                resolveInvocation(invocationID: started.invocation, outcome: result.isError ? .failed(text) : .succeeded(.string(text)))
            }
            finishExecution(started.execution, output: text, isError: result.isError)
        default:
            return
        }
    }

    private var configurationToolNames: Set<String> { [ConversationTool.schema.name] }

    private func setRemoteLink(_ link: RemoteLink?) {
        guard link != remoteLink else { return }
        Log.session.info("Conversation.remote link id=\(id) state=\(link.map { "\($0)" } ?? "live")")
        remoteLink = link
        remoteLinkReveal?.cancel()
        remoteLinkReveal = nil
        guard let link, presentedRemoteLink == nil else {
            presentedRemoteLink = link
            return
        }
        remoteLinkReveal = Task { @MainActor [weak self] in
            try? await Task.sleep(for: .milliseconds(500))
            guard !Task.isCancelled, let self, remoteLink == link else { return }
            presentedRemoteLink = link
        }
    }

    private func recordRemoteRepository(_ event: JSONValue) {
        guard let fields = event.objectValue else { return }
        if fields["type"]?.stringValue == "git_repository_removed", let root = fields["root"]?.stringValue {
            forgetRemoteRepository(root)
            return
        }
        guard fields["type"]?.stringValue == "git_repository",
              let value = fields["repository"], var binding = remoteAgent else { return }
        guard let repository = try? RemoteGitStatus.decoder.decode(RemoteGitRepository.self, from: JSONEncoder().encode(value)) else {
            Log.session.warning("Conversation.remote repository undecodable id=\(id)")
            return
        }
        var repositories = binding.repositories ?? []
        if let index = repositories.firstIndex(where: { $0.root == repository.root }) {
            repositories[index] = repository
        } else {
            repositories.append(repository)
        }
        binding.repositories = repositories
        remoteAgent = binding
        Log.session.info("Conversation.remote repository id=\(id) count=\(repositories.count)")
    }

    func remoteRepositoryStatus(_ root: String) async throws -> RemoteGitStatus {
        do {
            let status = try RemoteGitStatus.decode(try await callRepository("repositories.status", root, [:], timeout: .seconds(10)))
            updateRemoteSummary(root, status.summary)
            return status
        } catch let error as RemoteAgentError where error.isMissingRepository {
            forgetRemoteRepository(root)
            throw error
        }
    }

    func pruneRemoteRepositories() async {
        for root in remoteAgent?.repositories?.map(\.root) ?? [] {
            _ = try? await remoteRepositoryStatus(root)
        }
    }

    private func forgetRemoteRepository(_ root: String) {
        guard var binding = remoteAgent, var repositories = binding.repositories,
              let index = repositories.firstIndex(where: { $0.root == root }) else { return }
        repositories.remove(at: index)
        binding.repositories = repositories
        remoteAgent = binding
        Log.session.info("Conversation.remote repository removed id=\(id) count=\(repositories.count)")
    }

    func remoteRepositoryDiff(_ root: String, path: String, commit: String? = nil) async throws -> RemoteGitStatus.Diff {
        var params: [String: JSONValue] = ["path": .string(path)]
        if let commit { params["commit"] = .string(commit) }
        let value = try await callRepository("repositories.diff", root, params, timeout: .seconds(10))
        return try JSONDecoder().decode(RemoteGitStatus.Diff.self, from: JSONEncoder().encode(value))
    }

    func remoteRepositoryCommit(_ root: String, sha: String) async throws -> RemoteGitStatus.CommitFiles {
        let value = try await callRepository("repositories.commit", root, ["sha": .string(sha)], timeout: .seconds(10))
        return try JSONDecoder().decode(RemoteGitStatus.CommitFiles.self, from: JSONEncoder().encode(value))
    }

    func switchRemoteBranch(_ root: String, to branch: String) async throws -> RemoteGitStatus {
        Log.session.info("Conversation.remote switchBranch id=\(id)")
        let status = try RemoteGitStatus.decode(try await callRepository("repositories.switch", root, ["branch": .string(branch)], timeout: .seconds(20)))
        updateRemoteSummary(root, status.summary)
        return status
    }

    func contextLayout() async throws -> ContextLayout {
        let value: JSONValue
        if let binding = remoteAgent {
            guard let conversationID = binding.conversationID else { throw RemoteAgentError.invalidResponse("conversations.context") }
            value = try await RemoteAgentDirectory.shared.client(for: binding.endpoint)
                .call("conversations.context", .object(["id": .string(conversationID)]), timeout: .seconds(10))
        } else {
            try await durablePreparation?.value
            guard let route = durableRoute else { throw RuntimeError.bridge("Pi conversation is not attached") }
            value = try await route.session.runtime.command(.object(["action": .string("conversationContext"),
                "conversationID": .int(route.conversationID), "layout": .bool(true)]))
        }
        let layout = try ContextLayout.decode(value).scaled(to: latestContextFill?.used)
        Log.session.info("Conversation.contextLayout id=\(id) remote=\(remoteAgent != nil) categories=\(layout.categories.count) estimated=\(layout.estimatedTotal)")
        return layout
    }

    private func callRepository(_ method: String, _ root: String, _ fields: [String: JSONValue], timeout: Duration) async throws -> JSONValue {
        guard let binding = remoteAgent, let conversationID = binding.conversationID else {
            throw RemoteAgentError.invalidResponse(method)
        }
        var params = fields
        params["id"] = .string(conversationID)
        params["root"] = .string(root)
        return try await RemoteAgentDirectory.shared.client(for: binding.endpoint).call(method, .object(params), timeout: timeout)
    }

    private func updateRemoteSummary(_ root: String, _ summary: RemoteGitSummary) {
        guard var binding = remoteAgent, var repositories = binding.repositories,
              let index = repositories.firstIndex(where: { $0.root == root }),
              repositories[index].summary.map({ ($0.branch, $0.ahead, $0.behind, $0.changes) != (summary.branch, summary.ahead, summary.behind, summary.changes) }) ?? true
        else { return }
        repositories[index].summary = summary
        binding.repositories = repositories
        remoteAgent = binding
    }

    private func attachRemote(_ session: RemoteSession, lastSeq: inout Int?) async -> ConversationRunResult? {
        guard let conversationID = session.conversationID else { return ConversationRunResult(outcome: .aborted) }
        let since = lastSeq
        var attempt = 0
        while session.phase == .running {
            attempt += 1
            do {
                var request: [String: JSONValue] = [
                    "id": .string(conversationID), "context": session.context, "tools": session.tools,
                    "runningToolCalls": session.client.runningToolCalls(conversationID),
                ]
                if let since { request["since"] = .int(since) }
                request["profileEndpoint"] = ProfileServer.current?.endpoint.map(JSONValue.string)
                if let messageID = session.undelivered?.objectValue?["messageId"] { request["pendingMessageId"] = messageID }
                let opened = try await session.client.call("conversations.open", .object(request), timeout: .seconds(15))
                session.reachedAgent()
                let fields = opened.objectValue ?? [:]
                let replay = fields["replay"]?.stringValue ?? "none"
                let seq = fields["seq"]?.intValue ?? 0
                let running = fields["state"]?.stringValue == "running"
                session.client.markOpen(conversationID, seq: seq)
                session.client.markApplied(Self.remoteSelection(fields), for: conversationID)
                let verdict = RemoteAttachVerdict(since: since, seq: seq, replay: replay, running: running)
                let pending = session.undelivered != nil
                let delivered = fields["delivered"]?.boolValue
                Log.session.info("Conversation.remote attached id=\(id) attempt=\(attempt) since=\(since ?? -1) seq=\(seq) replay=\(replay) running=\(running) verdict=\(verdict) pending=\(pending) delivered=\(delivered.map { "\($0)" } ?? "unknown")")
                if delivered == true { session.undelivered = nil }
                switch verdict {
                case .missed:
                    setRemoteLink(nil)
                    if remoteAgent?.conversationID == conversationID { remoteAgent?.lastSeq = seq }
                    guard !running, recoverRemoteReply(fields["messages"]?.arrayValue ?? []) else {
                        return ConversationRunResult(outcome: .failed(message: Self.remoteEndedAway, kind: .provider))
                    }
                    return ConversationRunResult(outcome: .completed)
                case .notDelivered where !pending:
                    setRemoteLink(nil)
                    return ConversationRunResult(outcome: .failed(message: String(localized: "This message didn't reach the agent. Send it again."), kind: .provider))
                case .replay(let through):
                    setRemoteLink(through.map { .catchingUp(through: $0) })
                case .skipAhead, .notDelivered:
                    setRemoteLink(nil)
                }
                if verdict == .skipAhead { lastSeq = seq }
                return delivered == false || (delivered == nil && verdict == .notDelivered) ? await deliverRemote(session) : nil
            } catch {
                Log.session.info("Conversation.remote attach retry id=\(id) attempt=\(attempt)", error: error)
                guard await session.awaitRetry() else {
                    setRemoteLink(nil)
                    return remoteFailure(RemoteAgentError.timedOut(error.localizedDescription))
                }
            }
        }
        setRemoteLink(nil)
        Log.session.info("Conversation.remote attach stopped id=\(id) attempts=\(attempt)")
        return ConversationRunResult(outcome: .aborted)
    }

    private func recoverRemoteReply(_ messages: [JSONValue]) -> Bool {
        func role(_ value: JSONValue) -> String? { value.objectValue?["role"]?.stringValue }
        guard let start = turns.lastIndex(where: { if case .user = $0 { true } else { false } }),
              let requestIndex = messages.lastIndex(where: { role($0) == "user" }) else {
            Log.session.info("Conversation.remote recovery skipped id=\(id) reason=no-request")
            return false
        }
        let reply = messages[(requestIndex + 1)...].filter { ["assistant", "toolResult"].contains(role($0)) }
        let earlier = Set(turns[..<start].flatMap { turn -> [Int] in
            guard case .agent(let agent, _) = turn else { return [] }
            return agent.generations.compactMap { $0.assistantMessage.map { Int(($0.timestamp.timeIntervalSince1970 * 1000).rounded()) } }
        })
        let stamps = reply.filter { role($0) == "assistant" }.compactMap { $0.objectValue?["timestamp"]?.doubleValue.map { Int($0.rounded()) } }
        guard !stamps.isEmpty, earlier.isDisjoint(with: stamps) else {
            Log.session.info("Conversation.remote recovery skipped id=\(id) reason=no-new-reply assistants=\(stamps.count)")
            return false
        }
        let existing = turns.indices.contains(start + 1) ? turns[start + 1] : nil
        do {
            var entries: [JSONValue] = []
            var replyData: [String: JSONValue] = [:]
            if let existing {
                let encoded = try JSONDecoder().decode(JSONValue.self, from: JSONEncoder().encode(existing))
                entries.append(.object(["kind": .string("ox.native.turn"), "data": .object(["turn": encoded]), "model": .array([])]))
                replyData["turn"] = .object(["id": .string(existing.id.rawValue.uuidString)])
            }
            entries.append(.object(["kind": .string("remote.reply"), "id": .int(1), "data": .object(replyData),
                                    "model": .array(reply.map(RemoteAgentEvents.portable))]))
            let reserved = Set(turns.map(\.id)).subtracting([existing?.id].compactMap { $0 })
            let rebuilt = try DurableConversationProjection.turns(from: entries, scope: scope, reserving: reserved)
            guard case .agent? = rebuilt.first, rebuilt.count == 1 else {
                Log.session.error("Conversation.remote recovery failed id=\(id) reason=unexpected-turns count=\(rebuilt.count)")
                return false
            }
            replaceTurns(from: start + 1, with: rebuilt)
            Log.session.info("Conversation.remote recovered id=\(id) messages=\(reply.count) assistants=\(stamps.count) replaced=\(existing != nil)")
            return true
        } catch {
            Log.session.error("Conversation.remote recovery failed id=\(id)", error: error)
            return false
        }
    }

    var localSubscriptionAccount: (any SubscriptionAccount)? {
        remoteAgent == nil ? ProviderRegistry.shared.client(id: modelSelection.providerID)?.subscriptionAccount : nil
    }

    private func remoteModelFailure(_ assistant: AssistantMessage) -> ConversationRunResult {
        let raw = assistant.errorMessage ?? String(localized: "The agent's model request failed")
        let status = raw.prefix(while: \.isNumber).count == 3 ? Int(raw.prefix(3)) : nil
        let detail = Self.providerErrorDetail(raw)
        let kind = llmFailureKind(statusCode: status, message: raw)
        let agent = remoteAgentName ?? String(localized: "The agent")
        let provider = remoteAgent?.model?.provider ?? String(localized: "its provider")
        let usageLimited = isProviderUsageLimit(raw)
        Log.session.error("Conversation.remote model failed id=\(id) kind=\(kind.rawValue) usageLimit=\(usageLimited) status=\(status ?? 0) error=\(LogPrivacy.text(raw, limit: 300))")
        let message = switch kind {
        case _ where usageLimited: String(localized: "\(assistant.model) on \(agent) has reached its usage limit. Try again after the limit resets, or switch this conversation to another model.")
        case .authentication: String(localized: "\(agent) couldn't sign in to \(provider): \(detail). Log in again on that computer with ox agent login, then retry.")
        case .rateLimited, .network: raw
        case .contextOverflow: String(localized: "This conversation is too long for \(assistant.model) on \(agent): \(detail)")
        case .unsupportedInput, .provider: String(localized: "\(provider) error on \(agent): \(detail)")
        }
        return ConversationRunResult(outcome: .failed(message: message, kind: kind))
    }

    private static func providerErrorDetail(_ raw: String) -> String {
        guard let start = raw.firstIndex(of: "{"), let data = String(raw[start...]).data(using: .utf8),
              let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else { return raw }
        let error = object["error"] as? [String: Any]
        return (error?["message"] as? String) ?? (object["message"] as? String) ?? raw
    }

    private func remoteFailure(_ error: Error) -> ConversationRunResult {
        let unreachable = switch error {
        case RemoteAgentError.disconnected, RemoteAgentError.timedOut: true
        case let error as URLError: error.code != .cancelled
        default: false
        }
        Log.session.error("Conversation.remote failed id=\(id) unreachable=\(unreachable)", error: error)
        guard unreachable else { return ConversationRunResult(outcome: .failed(message: error.localizedDescription, kind: .provider)) }
        let name = remoteAgentName ?? String(localized: "The agent")
        return ConversationRunResult(outcome: .failed(
            message: String(localized: "\(name) is unreachable. Make sure ox agent serve is running there, then try again."), kind: .provider))
    }

    private static func remoteToolPurpose(_ call: ToolCall) -> String {
        let fields = call.arguments.objectValue ?? [:]
        let detail = ["command", "path", "pattern", "file_path"].lazy.compactMap { fields[$0]?.stringValue }.first
        return detail.map { "\(call.name) \($0)" } ?? call.name
    }

    private func callRemoteTool(_ params: JSONValue, tools: [any AgentTool], client: RemoteAgentClient) async -> JSONValue {
        let fields = params.objectValue ?? [:]
        guard let name = fields["name"]?.stringValue, let tool = tools.first(where: { $0.name == name }) else {
            return Self.remoteToolFailure("Unknown Ox tool")
        }
        let callID = fields["toolCallId"]?.stringValue ?? UUID().uuidString
        let startedAt = ContinuousClock.now
        do {
            let result = try await tool.execute(toolCallId: callID, args: fields["args"] ?? .object([:]))
            Log.session.info("Conversation.remote tool id=\(id) name=\(name) isError=\(result.isError) durationMs=\(TurnLatencyTrace.milliseconds(startedAt.duration(to: .now)))")
            return await remoteToolContent(result, client: client, conversationID: fields["id"]?.stringValue ?? "")
        } catch {
            Log.session.error("Conversation.remote tool failed id=\(id) name=\(name)", error: error)
            return Self.remoteToolFailure(error.localizedDescription)
        }
    }

    private func remoteToolContent(_ result: ToolResult, client: RemoteAgentClient, conversationID: String) async -> JSONValue {
        var content: [JSONValue] = []
        for block in result.content {
            switch block {
            case .text(let text):
                content.append(Self.remoteText(text.text))
            case .attachment(let file):
                let name = file.virtualPath ?? file.userFacingName
                let copy = await remoteCopyNote(file, client: client, conversationID: conversationID)
                content.append(Self.remoteText(copy.map { "[Ox file: \(name). \($0)]" } ?? "[Ox file: \(name)]"))
            case .thinking, .toolCall:
                continue
            }
        }
        for attachment in result.transientAttachments {
            if attachment.kind == .image {
                content.append(.object(["type": .string("image"), "data": .string(attachment.data.base64EncodedString()), "mimeType": .string(attachment.mimeType)]))
            } else if let path = await uploadRemote(attachment.data, name: attachment.displayName, client: client, conversationID: conversationID) {
                content.append(Self.remoteText("[Ox file: \(attachment.displayName). A copy is on this machine at \(path)]"))
            } else {
                content.append(Self.remoteText("[Ox file: \(attachment.displayName) could not be copied to this machine]"))
            }
        }
        return .object(["content": .array(content), "isError": .bool(result.isError)])
    }

    private static func remoteText(_ text: String) -> JSONValue {
        .object(["type": .string("text"), "text": .string(text)])
    }

    private func remoteCopyNote(_ file: FileItem, client: RemoteAgentClient, conversationID: String) async -> String? {
        let transmitted = await VideoTransmission.prepare(file.fileURL, name: file.displayName)
        defer { transmitted.discard() }
        do {
            let handle = try FileHandle(forReadingFrom: transmitted.url)
            defer { try? handle.close() }
            let size = Int(try handle.seekToEnd())
            try handle.seek(toOffset: 0)
            let path = await uploadRemote(size: size, name: transmitted.name, client: client, conversationID: conversationID) { count in
                guard let data = try handle.read(upToCount: count), data.count == count else { throw CocoaError(.fileReadCorruptFile) }
                return data
            }
            guard let path else { return nil }
            guard case .compressed = transmitted.source else { return "A copy is on this machine at \(path)" }
            return "A copy is on this machine at \(path) (compressed to 720p MP4)"
        } catch {
            Log.session.error("Conversation.remote upload unreadable id=\(id) file=\(file.fileName)", error: error)
            return nil
        }
    }

    private func uploadRemote(_ data: Data, name: String, client: RemoteAgentClient, conversationID: String) async -> String? {
        var offset = 0
        return await uploadRemote(size: data.count, name: name, client: client, conversationID: conversationID) { count in
            defer { offset += count }
            return data[offset..<offset + count]
        }
    }

    private func uploadRemote(size: Int, name: String, client: RemoteAgentClient, conversationID: String,
                              next: (Int) throws -> Data) async -> String? {
        let startedAt = ContinuousClock.now
        let chunkBytes = 256 * 1024
        var offset = 0
        do {
            repeat {
                let count = min(chunkBytes, size - offset)
                let written = try await client.call("files.write", .object([
                    "id": .string(conversationID), "name": .string(FileStore.sanitizedFilename(name)),
                    "size": .int(size), "offset": .int(offset), "data": .string(try next(count).base64EncodedString()),
                ]))
                offset += count
                if let path = written.objectValue?["path"]?.stringValue {
                    Log.session.info("Conversation.remote upload id=\(id) bytes=\(size) durationMs=\(TurnLatencyTrace.milliseconds(startedAt.duration(to: .now)))")
                    return path
                }
            } while offset < size
            Log.session.error("Conversation.remote upload incomplete id=\(id) bytes=\(size)")
        } catch {
            Log.session.error("Conversation.remote upload failed id=\(id) bytes=\(size) offset=\(offset)", error: error)
        }
        return nil
    }

    private func adoptRemoteImages(_ event: JSONValue, into events: inout RemoteAgentEvents) async -> JSONValue {
        guard var fields = event.objectValue, fields["type"]?.stringValue == "tool_execution_end",
              var result = fields["result"]?.objectValue, let content = result["content"]?.arrayValue,
              content.contains(where: { $0.objectValue?["type"]?.stringValue == "image" }) else { return event }
        let call = fields["toolCallId"]?.stringValue.flatMap(events.toolCall(id:))
        var adopted: [JSONValue] = []
        for block in content {
            guard let image = block.objectValue, image["type"]?.stringValue == "image",
                  let data = image["data"]?.stringValue.flatMap({ Data(base64Encoded: $0) }) else {
                adopted.append(block)
                continue
            }
            let suffix = image["mimeType"]?.stringValue.flatMap { UTType(mimeType: $0)?.preferredFilenameExtension } ?? "png"
            do {
                let file = try await importAttachment(data: data, suggestedName: Self.remoteImageName(call, suffix: suffix))
                events.adopt(file)
                adopted += DurableMessageCodec.blocks([.attachment(file)])
                Log.session.info("Conversation.remote image adopted id=\(id) file=\(file.fileName) bytes=\(data.count)")
            } catch {
                Log.session.error("Conversation.remote image failed id=\(id) bytes=\(data.count)", error: error)
                adopted.append(block)
            }
        }
        result["content"] = .array(adopted)
        fields["result"] = .object(result)
        return .object(fields)
    }

    static func remoteImageName(_ call: ToolCall?, suffix: String) -> String {
        let arguments = call?.arguments.objectValue ?? [:]
        if let path = ["path", "file_path", "filePath"].lazy.compactMap({ arguments[$0]?.stringValue }).first {
            let name = URL(fileURLWithPath: path).lastPathComponent
            if UTType(filenameExtension: URL(fileURLWithPath: name).pathExtension)?.conforms(to: .image) == true { return name }
        }
        let label = [arguments["purpose"]?.stringValue, call?.name]
            .compactMap { $0?.trimmingCharacters(in: .whitespacesAndNewlines) }
            .first { !$0.isEmpty } ?? "Agent image"
        return "\(label).\(suffix)"
    }

    private static func remoteToolFailure(_ message: String) -> JSONValue {
        .object(["content": .array([.object(["type": .string("text"), "text": .string(message)])]), "isError": .bool(true)])
    }

    private func answerRemotePrompt(_ params: JSONValue, client: RemoteAgentClient, conversationID: String) async {
        let fields = params.objectValue ?? [:]
        guard let promptID = fields["promptId"]?.stringValue else { return }
        let title = fields["title"]?.stringValue ?? ""
        let text = [title, fields["message"]?.stringValue].compactMap { $0 }.filter { !$0.isEmpty }.joined(separator: "\n\n")
        var response: [String: JSONValue] = ["id": .string(conversationID), "promptId": .string(promptID)]
        switch fields["method"]?.stringValue {
        case "confirm":
            let allow = String(localized: "Allow")
            let answer = await awaitPrompt(prompt: text, options: [allow, String(localized: "Deny")], kind: .permission)
            response["confirmed"] = .bool(answer == allow)
        case "select":
            let options = fields["options"]?.arrayValue?.compactMap(\.stringValue) ?? []
            response["value"] = .string(await awaitPrompt(prompt: text, options: options))
        default:
            let request = UserInputRequest(body: text, fields: [
                UserInputField(name: "answer", label: String(localized: "Answer"), kind: .text, prefill: nil, contentType: nil, storage: .plain),
            ])
            response["value"] = .string(await presentInput(request)?["answer"] ?? Self.abortedAnswer)
        }
        do { _ = try await client.call("conversations.respond", .object(response)) }
        catch { Log.session.error("Conversation.remote respond failed id=\(id)", error: error) }
    }
}

nonisolated enum RemoteTurnRecord: Sendable {
    case request
    case reply
    case background
}

enum RemoteLink: Equatable {
    case connecting
    case reconnecting
    case catchingUp(through: Int)
}

nonisolated enum RemoteAttachVerdict: Equatable, Sendable {
    case replay(through: Int?)
    case skipAhead
    case missed
    case notDelivered

    init(since: Int?, seq: Int, replay: String, running: Bool) {
        if seq < (since ?? 0) || (replay == "gap" && !running) {
            self = .missed
        } else if replay == "gap" {
            self = .skipAhead
        } else if seq == since, !running {
            self = .notDelivered
        } else {
            self = .replay(through: replay == "complete" && seq > (since ?? seq) ? seq : nil)
        }
    }
}

enum RemoteStart {
    case send(ConversationInput)
    case attach(String, since: Int)

    var conversationID: String? {
        if case .attach(let id, _) = self { id } else { nil }
    }
}

final class RemoteSession {
    let client: RemoteAgentClient
    var conversationID: String?
    var context: JSONValue = .object([:])
    var tools: JSONValue = .array([])
    var undelivered: JSONValue?
    var joinsRunningTurn = false
    var joining: JSONValue?
    var work: Task<ConversationRunResult, Never>?
    enum Phase { case running, stopping, detached }

    private(set) var phase = Phase.running
    var acceptsSteer: Bool { phase == .running && conversationID != nil }
    private static let reconnectLimit: Duration = .seconds(300)
    private var sleeper: Task<Void, Never>?
    private var unreachableSince: ContinuousClock.Instant?
    private var outcome: ConversationRunResult?
    private var outcomeWaiter: (@Sendable (sending ConversationRunResult) -> Void)?

    init(client: RemoteAgentClient, conversationID: String?) {
        self.client = client
        self.conversationID = conversationID
    }

    func result() async -> ConversationRunResult {
        if let outcome { return outcome }
        return await withOnceContinuation { outcomeWaiter = $0 }
    }

    func settle(_ result: ConversationRunResult) {
        guard outcome == nil else { return }
        outcome = result
        outcomeWaiter?(result)
        outcomeWaiter = nil
    }

    func requestStop() async {
        guard phase == .running else { return }
        phase = .stopping
        sleeper?.cancel()
        settle(ConversationRunResult(outcome: .aborted))
        Log.session.info("Conversation.remote stop requested conversation=\(conversationID ?? "unsent")")
        guard let conversationID else { return }
        client.setToolHandler(nil, for: conversationID)
        await client.stop(conversationID)
    }

    func detach() {
        guard phase == .running else { return }
        phase = .detached
        sleeper?.cancel()
        work?.cancel()
    }

    func reachedAgent() { unreachableSince = nil }

    func awaitRetry() async -> Bool {
        let since = unreachableSince ?? .now
        unreachableSince = since
        let remaining = since + Self.reconnectLimit - .now
        guard remaining > .zero else {
            Log.session.info("Conversation.remote reconnect gave up conversation=\(conversationID ?? "unsent")")
            return false
        }
        let client = client
        let task = Task<Void, Never> {
            await withTaskGroup(of: Void.self) { group in
                group.addTask { @MainActor in
                    if client.isConnected { try? await Task.sleep(for: RemoteAgentClient.retryInterval) } else { await client.waitUntilOpen() }
                }
                group.addTask { try? await Task.sleep(for: remaining) }
                await group.next()
                group.cancelAll()
            }
        }
        sleeper = task
        await task.value
        sleeper = nil
        return true
    }
}

extension Conversation {
    func remoteAppModel(_ binding: RemoteAgentBinding) async -> JSONValue {
        let directory = RemoteAgentDirectory.shared
        await directory.refreshUnknown()
        let reference = binding.model ?? directory.defaultModels[binding.endpoint]
        let online = directory.statuses[binding.endpoint]?.isOnline == true
        return .object([
            "agent": .object([
                "name": .string(directory.displayName(for: binding.endpoint)),
                "address": .string(binding.endpoint.absoluteString),
                "machine": directory.machine(for: binding.endpoint).map(JSONValue.string) ?? .null,
                "folder": (binding.cwd ?? binding.folder).map(JSONValue.string) ?? .null,
            ]),
            "provider": .object(["id": .string(reference?.provider ?? "agent"), "name": .string(reference?.provider ?? directory.displayName(for: binding.endpoint))]),
            "model": .object(["id": .string(reference?.id ?? "default"), "name": .string(reference.flatMap { directory.modelName($0, endpoint: binding.endpoint) } ?? reference?.id ?? "Agent default")]),
            "agentDefault": .bool(binding.model == nil),
            "supportsTools": .bool(true),
            "thinkingLevel": remoteThinkingLevel.map(JSONValue.string) ?? .null,
            "change": .null,
            "authentication": .object([
                "method": .string("agent"), "status": .string(online ? "ready" : "unavailable"),
                "settingsPath": .string("Settings > Agents"),
            ]),
        ])
    }

    func setRemoteAppModel(_ options: JSONValue, binding: RemoteAgentBinding) async throws -> JSONValue {
        let fields = options.objectValue?["selection"]?.objectValue ?? [:]
        let model = try await Self.remoteModel(fields, endpoint: binding.endpoint, action: "ox.conversation.setModel")
        let thinking = fields["thinkingLevel"]?.stringValue
        let changed = binding.model != model.reference || thinking.map { $0 != remoteThinkingLevel } == true
        updateRemoteSelection(model: model, thinking: thinking)
        return .object([
            "status": .string(binding.conversationID == nil || !isBusy ? "applied" : "pending"),
            "selection": .object(["provider": .string(model.reference.provider), "model": .string(model.reference.id)]),
            "changed": .bool(changed),
        ])
    }

    static func remoteModel(_ fields: [String: JSONValue], endpoint: URL, action: String) async throws -> RemoteAgentModel {
        let directory = RemoteAgentDirectory.shared
        if directory.models[endpoint]?.isEmpty ?? true { await directory.refresh(endpoint) }
        let available = directory.models[endpoint] ?? []
        guard let provider = fields["provider"]?.stringValue, let modelID = fields["model"]?.stringValue,
              let model = available.first(where: { $0.reference == AgentModelReference(provider: provider, id: modelID) }) else {
            let examples = available.prefix(20).map { "\($0.reference.provider)/\($0.reference.id)" }.joined(separator: ", ")
            throw OxFunctionError(code: "invalid_argument",
                message: "\(action): the agent \(directory.displayName(for: endpoint)) has no model \(fields["provider"]?.stringValue ?? "?")/\(fields["model"]?.stringValue ?? "?").",
                recovery: available.isEmpty ? "The agent's models are unavailable; check that it is reachable in app/status.json." : "Use a provider and model from the agent, for example: \(examples).")
        }
        if let level = fields["thinkingLevel"]?.stringValue, !model.thinkingLevels.contains(level) {
            throw OxFunctionError(code: "invalid_argument", message: "\(action): \(model.name) does not support thinking level \(level).",
                recovery: "Use one of: \(model.thinkingLevels.joined(separator: ", ")).")
        }
        return model
    }
}

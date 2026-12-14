import Foundation

nonisolated enum DurableConversationProjection {
    private struct Decoration {
        let turnID: TurnID
        let generation: ModelGeneration
        let steps: [Step]

        func matchingSteps(for call: ToolCall) -> [Step] {
            steps.filter { step in
                if let recorded = step.toolCall { return recorded == call }
                if let result = step.toolResult { return result.toolCallId == call.id && result.toolName == call.name }
                if step.id.rawValue.uuidString == call.id { return true }
                guard case .execute(let execution) = step.kind else { return false }
                return call.arguments.objectValue?["source"]?.stringValue == execution.source
            }
        }
    }

    static func turns(from entries: [JSONValue], scope: ProfileScope, files: FileDirectoryListing? = nil,
                      reserving reserved: Set<TurnID> = []) throws -> [Turn] {
        let annotations = annotations(from: entries, scope: scope, files: files)
        let decorations = annotations.flatMap { turn -> [Decoration] in
            guard case .agent(let agent, let id) = turn else { return [] }
            return agent.generations.map { generation in
                Decoration(turnID: id, generation: generation, steps: agent.steps.filter { $0.generation == generation.id })
            }
        }
        var builder = Builder(annotations: annotations, decorations: decorations, usedTurnIDs: reserved)
        var seen = Set<Int>()
        for entry in entries {
            guard let fields = entry.objectValue else { throw RuntimeError.bridge("Invalid Pi presentation entry") }
            let kind = fields["kind"]?.stringValue ?? ""
            guard kind != "pi.reset", kind != "pi.compaction" else { continue }
            let models = fields["model"]?.arrayValue ?? []
            guard !models.isEmpty else { continue }
            guard let id = fields["id"]?.intValue, seen.insert(id).inserted else {
                throw RuntimeError.bridge("Pi presentation entry identity is missing or duplicated")
            }
            let namespace = "pi:\(scope.profileID?.uuidString ?? "scope"):\(fields["conversationId"]?.intValue ?? 0):\(id)"
            if kind == BackgroundExecutions.followUpEntryKind {
                builder.finishAgent()
                continue
            }
            let data = fields["data"]?.objectValue
            let turnID = data?["turn"]?.objectValue?["id"]?.stringValue.flatMap(UUID.init(uuidString:)).map { TurnID($0) }
            for (index, value) in models.enumerated() where value.objectValue?["role"]?.stringValue != "system" {
                let message = try DurableMessageCodec.decode(value, scope: scope, includeTransientReferences: false, files: files)
                try builder.append(message, namespace: "\(namespace):\(index)", turnID: turnID)
            }
        }
        builder.finishAgent()
        return builder.turns
    }

    private static func annotations(from entries: [JSONValue], scope: ProfileScope, files: FileDirectoryListing?) -> [Turn] {
        let decoder = JSONDecoder()
        decoder.userInfo[.profileScope] = scope
        decoder.userInfo[.fileDirectoryListing] = files
        var latest: [Turn] = []
        var seen = Set<TurnID>()
        var storedBytes = 0
        var restoredBytes = 0
        for entry in entries.reversed() {
            guard let fields = entry.objectValue,
                  ["ox.native.turn", "ox.native.presentation"].contains(fields["kind"]?.stringValue ?? ""),
                  let stored = fields["data"]?.objectValue?["turn"] else { continue }
            let (value, restored) = restoringStepText(stored)
            restoredBytes += restored
            do {
                let json = Data(value.jsonString().utf8)
                storedBytes += json.count - restored
                let turn = try decoder.decode(Turn.self, from: json)
                if seen.insert(turn.id).inserted { latest.append(turn) }
            } catch {
                Log.session.warning("PiDurable presentation annotation ignored entry=\(fields["id"]?.intValue ?? -1)", error: error)
            }
        }
        if storedBytes > 0 {
            Log.session.info("PiDurable annotations count=\(latest.count) storedBytes=\(storedBytes) restoredBytes=\(restoredBytes)")
        }
        return latest.reversed()
    }

    private static func restoringStepText(_ turn: JSONValue) -> (JSONValue, Int) {
        guard var fields = turn.objectValue, var agent = fields["agent"]?.objectValue,
              let steps = agent["steps"]?.arrayValue, let generations = agent["generations"]?.arrayValue else { return (turn, 0) }
        var texts: [String: [String]] = [:]
        for generation in generations {
            guard let id = generation.objectValue?["id"]?.stringValue,
                  let content = generation.objectValue?["assistantMessage"]?.objectValue?["content"]?.arrayValue else { continue }
            texts[id] = content.compactMap { block in
                guard block.objectValue?["type"]?.stringValue == "text" else { return nil }
                return block.objectValue?["text"]?.objectValue?["text"]?.stringValue
            }
        }
        var restoredBytes = 0
        let restoredSteps = steps.map { step -> JSONValue in
            guard var value = step.objectValue, let index = value["generationTextIndex"]?.intValue,
                  let generation = value["generation"]?.stringValue,
                  let candidates = texts[generation], candidates.indices.contains(index) else { return step }
            value["generationTextIndex"] = nil
            value["text"] = .string(candidates[index])
            restoredBytes += candidates[index].utf8.count
            return .object(value)
        }
        guard restoredBytes > 0 else { return (turn, 0) }
        agent["steps"] = .array(restoredSteps)
        fields["agent"] = .object(agent)
        return (.object(fields), restoredBytes)
    }

    private struct Builder {
        let annotations: [Turn]
        let decorations: [Decoration]
        var usedTurnIDs: Set<TurnID>
        var turns: [Turn] = []
        var agent: AgentTurn?
        var agentID: TurnID?
        var toolDecorations: [StepID: [Step]] = [:]

        mutating func append(_ message: Message, namespace: String, turnID: TurnID?) throws {
            switch message {
            case .user(let user):
                finishAgent()
                let intent = user.content.concatenatedText
                let attachments = user.content.compactMap { block -> FileItem? in
                    if case .attachment(let file) = block { return file }
                    return nil
                }
                let rich = annotations.compactMap { turn -> (UserTurn, TurnID)? in
                    guard case .user(let candidate, let id) = turn,
                          turnID == nil || turnID == id,
                          candidate.intent == intent,
                          candidate.attachments.map(\.fileName) == attachments.map(\.fileName) else { return nil }
                    return (candidate, id)
                }
                let exact = rich.filter { abs($0.0.at.timeIntervalSince(user.timestamp)) < 0.001 }
                let matched = exact.last ?? (rich.count == 1 ? rich.first : nil)
                let skill = matched?.0.skillInvocation.flatMap { $0.expandedIntent == intent ? $0 : nil }
                let id = unused(turnID) ?? unused(matched?.1) ?? derivedTurnID(namespace + ":user")
                usedTurnIDs.insert(id)
                turns.append(.user(UserTurn(intent: intent, attachments: attachments, at: matched?.0.at ?? user.timestamp,
                                            submissionID: matched?.0.submissionID, skillInvocation: skill), id: id))
            case .assistant(let assistant):
                appendAssistant(assistant, namespace: namespace, turnID: turnID)
            case .toolResult(let result):
                try appendResult(result)
            case .system:
                break
            }
        }

        func unused(_ id: TurnID?) -> TurnID? {
            id.flatMap { usedTurnIDs.contains($0) || $0 == agentID ? nil : $0 }
        }

        func derivedTurnID(_ namespace: String) -> TurnID {
            var id = TurnID(StableID.uuid(namespace))
            var collisions = 0
            while unused(id) == nil {
                collisions += 1
                id = TurnID(StableID.uuid("\(namespace):\(collisions)"))
            }
            if collisions > 0 { Log.session.warning("PiDurable projection derived turn ID collided namespace=\(namespace) collisions=\(collisions)") }
            return id
        }

        mutating func appendAssistant(_ assistant: AssistantMessage, namespace: String, turnID: TurnID?) {
            let candidates = decorations.filter { decoration in
                guard decoration.generation.model == assistant.model else { return false }
                let calls = assistant.content.toolCalls
                if calls.isEmpty {
                    let recorded = decoration.generation.assistantMessage?.timestamp ?? decoration.generation.at
                    return abs(recorded.timeIntervalSince(assistant.timestamp)) < 0.001
                        && decoration.generation.assistantMessage?.content == assistant.content
                }
                return calls.allSatisfy { call in
                    !decoration.matchingSteps(for: call).isEmpty
                        || decoration.generation.assistantMessage?.content.toolCalls.contains(call) == true
                }
            }
            let rich = candidates.min { lhs, rhs in
                func distance(_ decoration: Decoration) -> TimeInterval {
                    abs((decoration.generation.assistantMessage?.timestamp ?? decoration.generation.at).timeIntervalSince(assistant.timestamp))
                }
                return distance(lhs) < distance(rhs)
            }
            if agent == nil {
                agent = AgentTurn(at: assistant.timestamp, generations: [], steps: [], outcome: .running)
                agentID = unused(turnID) ?? unused(rich?.turnID) ?? derivedTurnID(namespace + ":agent")
            }
            let generationID = AgentGenerationID(StableID.uuid(namespace + ":generation"))
            agent?.generations.append(ModelGeneration(id: generationID, at: assistant.timestamp, model: assistant.model,
                                                     outcome: DurableConversationProjection.outcome(for: assistant), assistantMessage: assistant))
            for (index, block) in assistant.content.enumerated() {
                let stepID = StepID(StableID.uuid(namespace + ":block:\(index)"))
                switch block {
                case .text(let text):
                    agent?.steps.append(Step(id: stepID, generation: generationID, kind: .text(text.text)))
                case .thinking(let thinking):
                    agent?.steps.append(Step(id: stepID, generation: generationID, kind: .reasoning(thinking.thinking)))
                case .toolCall(let call):
                    let matching = candidates.flatMap { $0.matchingSteps(for: call) }
                    toolDecorations[stepID] = matching
                    let kind = DurableConversationProjection.action(for: call, decoration: matching.last, id: stepID)
                    agent?.steps.append(Step(id: stepID, generation: generationID, kind: kind, toolCall: call))
                case .attachment(let file):
                    agent?.steps.append(Step(id: stepID, generation: generationID,
                                            kind: .execute(Execution(source: "", effects: [.artifact(file)], outcome: .succeeded(output: "")))))
                }
            }
            for step in rich?.steps ?? [] where step.toolCall == nil && step.toolResult == nil {
                let kind: Step.Kind
                switch step.kind {
                case .confirm(let prompt): kind = .confirm(DurableConversationProjection.sealed(prompt))
                case .choice(let prompt): kind = .choice(DurableConversationProjection.sealed(prompt))
                case .contextCompaction(let value): kind = .contextCompaction(value)
                default: continue
                }
                agent?.steps.append(Step(id: StepID(StableID.uuid(namespace + ":decoration:\(step.id.rawValue.uuidString)")),
                                        generation: generationID, kind: kind))
            }
        }

        mutating func appendResult(_ result: ToolResultMessage) throws {
            guard var current = agent, let index = current.steps.lastIndex(where: {
                $0.toolCall?.id == result.toolCallId && $0.toolResult == nil
            }) else { throw RuntimeError.bridge("Pi tool result has no matching canonical call") }
            guard let call = current.steps[index].toolCall, call.name == result.toolName else {
                throw RuntimeError.bridge("Pi tool result does not match its canonical capability")
            }
            let matching = toolDecorations.removeValue(forKey: current.steps[index].id) ?? []
            let decoration = matching.last { step in
                guard let recorded = step.toolResult else { return false }
                return recorded.toolCallId == result.toolCallId && recorded.toolName == result.toolName &&
                    recorded.isError == result.isError && recorded.content == result.content
            } ?? matching.last { $0.toolResult == nil }
            current.steps[index].kind = DurableConversationProjection.action(for: call, decoration: decoration, id: current.steps[index].id)
            current.steps[index].toolResult = result
            switch current.steps[index].kind {
            case .execute(var execution):
                execution.outcome = result.isError ? .failed(output: result.content.concatenatedText) : .succeeded(output: result.content.concatenatedText)
                for effectIndex in execution.effects.indices {
                    guard case .invocation(var invocation) = execution.effects[effectIndex],
                          invocation.id == StableID.uuid(DurableConversationProjection.invocationNamespace(for: current.steps[index])) else { continue }
                    invocation.outcome = result.isError ? .failed(result.content.concatenatedText) : .succeeded(result.diagnostics?.structuredContent)
                    execution.effects[effectIndex] = .invocation(invocation)
                }
                for block in result.content {
                    guard case .attachment(let file) = block,
                          !execution.effects.contains(.artifact(file)) else { continue }
                    execution.effects.append(.artifact(file))
                }
                for activated in result.activatedSkills {
                    guard !execution.effects.contains(where: {
                        if case .skill(let skill) = $0 { return skill.name == activated.name }
                        return false
                    }) else { continue }
                    execution.effects.append(.skill(Skill(name: activated.name, description: "", instructions: activated.content)))
                }
                current.steps[index].kind = .execute(execution)
            case .confirm(var prompt):
                prompt.outcome = DurableConversationProjection.promptOutcome(for: result, decoration: prompt)
                current.steps[index].kind = .confirm(prompt)
            case .choice(var prompt):
                prompt.outcome = DurableConversationProjection.promptOutcome(for: result, decoration: prompt)
                current.steps[index].kind = .choice(prompt)
            case .reasoning, .text, .contextCompaction, .wire:
                break
            }
            agent = current
        }

        mutating func finishAgent() {
            guard var current = agent, let id = agentID else { return }
            for index in current.generations.indices {
                let generation = current.generations[index]
                if current.steps.contains(where: { $0.generation == generation.id && $0.toolCall != nil && $0.toolResult == nil }) {
                    current.generations[index].outcome = .cancelled(at: generation.at)
                }
            }
            if let last = current.generations.last {
                current.outcome = last.assistantMessage?.stopReason == .toolUse ? .cancelled(at: last.at) : last.outcome
            } else { current.outcome = .cancelled(at: current.at) }
            if case .agent(let annotated, _)? = annotations.last(where: { $0.id == id }) {
                for generation in annotated.generations where generation.assistantMessage == nil
                    && !current.generations.contains(where: { $0.id == generation.id }) {
                    let standalone = annotated.steps.filter { step in
                        guard step.generation == generation.id, step.toolCall == nil, step.toolResult == nil,
                              case .execute(let execution) = step.kind else { return false }
                        return execution.source.isEmpty
                    }
                    guard !standalone.isEmpty else { continue }
                    current.generations.append(generation)
                    current.steps += standalone
                }
            }
            usedTurnIDs.insert(id)
            turns.append(.agent(current, id: id))
            agent = nil
            agentID = nil
            toolDecorations.removeAll()
        }
    }

    private static func action(for call: ToolCall, decoration: Step?, id: StepID) -> Step.Kind {
        switch decoration?.kind {
        case .confirm(let prompt): return .confirm(sealed(prompt))
        case .choice(let prompt): return .choice(sealed(prompt))
        case .execute(let execution):
            return .execute(Execution(source: call.arguments.objectValue?["source"]?.stringValue ?? "",
                                      effects: sealed(execution.effects), outcome: .failed(output: "Interrupted"),
                                      invocationTrace: execution.invocationTrace))
        default:
            let invocation = Invocation(id: StableID.uuid("pi:invocation:\(id.rawValue.uuidString)"), name: call.name,
                                        purpose: call.arguments.objectValue?["purpose"]?.stringValue ?? call.name,
                                        args: call.arguments, outcome: .failed("Interrupted"))
            return .execute(Execution(source: call.arguments.objectValue?["source"]?.stringValue ?? "",
                                      effects: [.invocation(invocation)], outcome: .failed(output: "Interrupted")))
        }
    }

    private static func outcome(for assistant: AssistantMessage) -> TurnOutcome {
        if let error = assistant.errorMessage {
            return error == "aborted" ? .cancelled(at: assistant.timestamp) : .failed(at: assistant.timestamp, message: error)
        }
        return switch assistant.stopReason {
        case .stop, .toolUse: .completed(at: assistant.timestamp)
        case .pending, .aborted: .cancelled(at: assistant.timestamp)
        case .error: .failed(at: assistant.timestamp, message: assistant.errorMessage ?? "Model generation failed")
        case .length: .failed(at: assistant.timestamp, message: assistant.errorMessage ?? "Model output token limit reached")
        }
    }

    private static func promptOutcome(for result: ToolResultMessage, decoration: AgentPrompt) -> PromptOutcome {
        let answer = result.content.concatenatedText
        let resolution = decoration.answer == answer ? decoration.resolution : nil
        return result.isError ? .cancelled(answer: answer, resolution: resolution) : .answered(answer: answer, resolution: resolution)
    }

    private static func sealed(_ prompt: AgentPrompt) -> AgentPrompt {
        var value = prompt
        if value.outcome == .pending { value.outcome = .cancelled(answer: "Interrupted", resolution: "Stopped") }
        return value
    }

    private static func sealed(_ effects: [ExecutionEffect]) -> [ExecutionEffect] {
        effects.map { effect in
            guard case .invocation(var invocation) = effect, invocation.outcome == .running else { return effect }
            invocation.outcome = .failed("Interrupted")
            return .invocation(invocation)
        }
    }

    private static func invocationNamespace(for step: Step) -> String {
        "pi:invocation:\(step.id.rawValue.uuidString)"
    }
}

import Foundation

nonisolated enum ConversationDocumentEvent {
    case appendUser(intent: String, attachments: [FileItem], skillInvocation: UserSkillInvocation? = nil, scheduleName: String? = nil, at: Date, submissionID: SubmissionID? = nil, id: TurnID = TurnID())
    case beginAgentTurn(at: Date, id: TurnID = TurnID())
    case resumeAgentTurn(id: TurnID)
    case beginGeneration(model: String, at: Date, id: AgentGenerationID = AgentGenerationID())
    case resumeGeneration(id: AgentGenerationID)
    case setGenerationAssistant(AssistantMessage)
    case finishGeneration(TurnOutcome)
    case appendText(String, id: StepID = StepID())
    case replaceGenerationText(String, id: StepID = StepID())
    case beginExecution(source: String, id: StepID = StepID())
    case finishExecution(output: String, isError: Bool)
    case recordToolExchange(ToolCall, ToolResultMessage, id: StepID = StepID())
    case embedServiceControl(ServiceControl)
    case embedServiceInspector(ServiceInspectorLink)
    case embedShoveler(Shoveler)
    case embedVideo(VideoWidget)
    case embedImage(ImageWidget)
    case embedFile(FileItem)
    case embedSkill(Skill)
    case attachMedia(FileItem)
    case appendInvocation(Invocation)
    case recordInvocation(Invocation)
    case setInvocationTrace(InvocationTrace)
    case appendProgress(String)
    case resolveInvocation(id: UUID, outcome: Invocation.Outcome)
    case redactExecution(Set<String>)
    case appendReasoning(String, id: StepID = StepID())
    case appendContextCompaction(ContextCompaction, id: StepID = StepID())
    case appendPrompt(AgentPrompt, choice: Bool, id: StepID = StepID())
    case resolvePrompt(id: StepID, answer: String, resolution: String?)
    case cancelPrompt(id: StepID, answer: String, resolution: String?)
    case finishAgentTurn(TurnOutcome)
    case sealLastTurn(at: Date)
    case sealAllTurns
    case truncate(beforeTurn: Int)
    case replaceTurns(from: Int, with: [Turn])
}

nonisolated struct ConversationDocument: Sendable {
    private(set) var turns: [Turn]
    private(set) var projection: [Block]
    private(set) var sourceTurnIDs: [RenderBlockID: TurnID]
    private(set) var fileReferencesRevision = UUID()
    private(set) var firstBlockOrdinal = 0
    private var nextBlockOrdinal: Int

    init(turns: [Turn] = []) {
        var normalized = ConversationFormat.normalize(turns)
        Self.reconcileMaterializedContent(in: &normalized)
        self.turns = normalized
        let projected = ConversationProjection.renderWithSource(normalized)
        projection = projected.map(\.0)
        sourceTurnIDs = Dictionary(uniqueKeysWithValues: projected.map { block, turnIndex in
            (RenderBlockID(block.id), normalized[turnIndex].id)
        })
        nextBlockOrdinal = projection.count
        validateIDs()
    }

    static func restoring(_ turns: [Turn]) -> ConversationDocument {
        var document = ConversationDocument(turns: turns)
        document.apply(.sealAllTurns)
        return document
    }

    static func restoring(_ older: [Turn], before ordinal: Int) -> ConversationDocument {
        var document = restoring(older)
        document.firstBlockOrdinal = ordinal - document.projection.count
        document.reproject()
        return document
    }

    mutating func prepend(_ older: ConversationDocument) -> Bool {
        guard older.firstBlockOrdinal + older.projection.count == firstBlockOrdinal else { return false }
        turns = older.turns + turns
        projection = older.projection + projection
        sourceTurnIDs.merge(older.sourceTurnIDs) { current, _ in current }
        firstBlockOrdinal = older.firstBlockOrdinal
        fileReferencesRevision = UUID()
        validateIDs()
        return true
    }

    static func replaying(_ turns: [Turn]) -> ConversationDocument {
        var state = ConversationDocument()
        for turnValue in ConversationFormat.normalize(turns) {
            switch turnValue {
            case let .user(turn, id):
                state.apply(.appendUser(intent: turn.intent, attachments: turn.attachments, skillInvocation: turn.skillInvocation, scheduleName: turn.scheduleName, at: turn.at, submissionID: turn.submissionID, id: id))
            case let .agent(turn, id):
                state.apply(.beginAgentTurn(at: turn.at, id: id))
                for generation in turn.generations {
                    state.apply(.beginGeneration(model: generation.model, at: generation.at, id: generation.id))
                    for step in turn.steps where step.generation == generation.id {
                        switch step.kind {
                        case let .reasoning(text):
                            state.apply(.appendReasoning(text, id: step.id))
                        case let .contextCompaction(value):
                            state.apply(.appendContextCompaction(value, id: step.id))
                        case let .text(text):
                            state.apply(.appendText(text, id: step.id))
                        case let .execute(execution):
                            state.apply(.beginExecution(source: execution.source, id: step.id))
                            for effect in execution.effects {
                                switch effect {
                                case let .invocation(invocation): state.apply(.appendInvocation(invocation))
                                case let .progress(message): state.apply(.appendProgress(message))
                                case let .serviceControl(control): state.apply(.embedServiceControl(control))
                                case let .serviceInspector(link): state.apply(.embedServiceInspector(link))
                                case let .shoveler(shoveler): state.apply(.embedShoveler(shoveler))
                                case let .video(video): state.apply(.embedVideo(video))
                                case let .image(image): state.apply(.embedImage(image))
                                case let .artifact(file): state.apply(.embedFile(file))
                                case let .skill(skill): state.apply(.embedSkill(skill))
                                case let .media(file): state.apply(.attachMedia(file))
                                }
                            }
                            if let trace = execution.invocationTrace { state.apply(.setInvocationTrace(trace)) }
                            if execution.outcome != .running {
                                state.apply(.finishExecution(output: execution.output, isError: execution.isError))
                            }
                        case let .confirm(prompt):
                            state.replayPrompt(prompt, choice: false, id: step.id)
                        case let .choice(prompt):
                            state.replayPrompt(prompt, choice: true, id: step.id)
                        case .wire:
                            break
                        }
                        if let toolCall = step.toolCall, let toolResult = step.toolResult {
                            state.recordToolExchange(toolCall, result: toolResult, id: step.id)
                        }
                    }
                    if let assistant = generation.assistantMessage { state.setGenerationAssistant(assistant) }
                    if generation.outcome != .running { state.apply(.finishGeneration(generation.outcome)) }
                }
                if turn.outcome != .running { state.apply(.finishAgentTurn(turn.outcome)) }
            }
        }
        state.validateIDs()
        return state
    }

    var hasOpenAgentTurn: Bool {
        guard case let .agent(turn, _) = turns.last else { return false }
        return turn.outcome == .running
    }

    var hasOpenGeneration: Bool {
        guard case let .agent(turn, _) = turns.last, turn.outcome == .running else { return false }
        return turn.generations.last?.outcome == .running
    }

    var hasOpenExecution: Bool {
        guard let generation = openGeneration,
              case let .agent(turn, _) = turns.last,
              Self.openExecutionIndex(in: turn, generation: generation.id) != nil else { return false }
        return true
    }

    var lastAgentTurnID: TurnID? {
        guard case let .agent(_, id) = turns.last else { return nil }
        return id
    }

    var lastGenerationID: AgentGenerationID? {
        guard case let .agent(turn, _) = turns.last else { return nil }
        return turn.generations.last?.id
    }

    var preview: String? {
        for case let .user(turn, _) in turns {
            let trimmed = (turn.skillInvocation?.displayTitle ?? turn.intent).trimmingCharacters(in: .whitespacesAndNewlines)
            if !trimmed.isEmpty { return String(trimmed.prefix(60)) }
        }
        return nil
    }

    var lastUserMessageAt: Date? {
        turns.reversed().lazy.compactMap { turn -> Date? in
            if case let .user(turn, _) = turn { turn.at } else { nil }
        }.first
    }

    var currentAgentTurnAt: Date {
        guard case let .agent(turn, _) = turns.last else { return Date() }
        return turn.at
    }

    var currentGenerationAt: Date {
        guard case let .agent(turn, _) = turns.last else { return currentAgentTurnAt }
        return turn.generations.last?.at ?? turn.at
    }

    func blocksWithTurn() -> [(Block, Int)] {
        let turnsByID = Dictionary(uniqueKeysWithValues: turns.enumerated().map { ($0.element.id, $0.offset) })
        return projection.compactMap { block in
            sourceTurnIDs[RenderBlockID(block.id)].flatMap { turnsByID[$0] }.map { (block, $0) }
        }
    }

    func blocksWithTurnID() -> [(block: Block, turnID: TurnID)] {
        projection.compactMap { block in
            sourceTurnIDs[RenderBlockID(block.id)].map { (block, $0) }
        }
    }

    var blockCount: Int { projection.count }

    func firstBlockID(forSubmissionID submissionID: UUID) -> UUID? {
        guard let turnID = turns.last(where: { entry in
            guard case .user(let turn, _) = entry else { return false }
            return turn.submissionID?.rawValue == submissionID
        })?.id else { return nil }
        return projection.reversed()
            .drop { sourceTurnIDs[RenderBlockID($0.id)] != turnID }
            .prefix { sourceTurnIDs[RenderBlockID($0.id)] == turnID }
            .last?.id
    }

    func turnIndex(containingBlock blockID: UUID) -> Int? {
        blocksWithTurn().first { $0.0.id == blockID }?.1
    }

    func lastUserTurn(through index: Int) -> (index: Int, turn: UserTurn)? {
        for candidate in stride(from: index, through: 0, by: -1) {
            if case let .user(turn, _) = turns[candidate] { return (candidate, turn) }
        }
        return nil
    }

    func lastUserTurnIndex(forSubmissionID submissionID: SubmissionID) -> Int? {
        turns.lastIndex { turn in
            guard case let .user(user, _) = turn else { return false }
            return user.submissionID == submissionID
        }
    }

    var runningAgentTurnIndex: Int? {
        turns.lastIndex { turn in
            guard case let .agent(agent, _) = turn else { return false }
            return agent.outcome == .running
        }
    }

    var runningExecution: Execution? {
        guard case let .agent(turn, _) = turns.last else { return nil }
        for step in turn.steps.reversed() {
            guard case let .execute(execution) = step.kind else { continue }
            return execution.outcome == .running ? execution : nil
        }
        return nil
    }

    func responseText(forSubmissionID submissionID: SubmissionID) -> String {
        guard let userIndex = turns.firstIndex(where: { turn in
            guard case let .user(user, _) = turn else { return false }
            return user.submissionID == submissionID
        }), turns.indices.contains(userIndex + 1),
              case let .agent(turn, _) = turns[userIndex + 1] else { return "" }
        return turn.steps.compactMap { step in
            if case let .text(text) = step.kind { return text }
            return nil
        }
        .joined(separator: "\n\n")
        .trimmingCharacters(in: .whitespacesAndNewlines)
    }

    var latestAgentRenamedTitle: String? {
        for turn in turns.reversed() {
            guard case let .agent(agent, _) = turn else { continue }
            for step in agent.steps.reversed() {
                guard case let .execute(execution) = step.kind else { continue }
                for effect in execution.effects.reversed() {
                    guard case let .invocation(invocation) = effect,
                          ConversationMigrator.isRenameAction(invocation.name),
                          case let .succeeded(value) = invocation.outcome,
                          value?.objectValue?["renamed"]?.boolValue == true else { continue }
                    return value?.objectValue?["title"]?.stringValue
                }
            }
        }
        return nil
    }

    func blocksWithTurnID(in requestedRange: Range<Int>) -> (range: Range<Int>, blocks: [(block: Block, turnID: TurnID)]) {
        let upperBound = min(max(0, requestedRange.upperBound), projection.count)
        var lowerBound = min(max(0, requestedRange.lowerBound), upperBound)
        guard lowerBound < upperBound else { return (lowerBound..<upperBound, []) }

        if let boundaryTurnID = sourceTurnIDs[RenderBlockID(projection[lowerBound].id)] {
            while lowerBound > 0,
                  sourceTurnIDs[RenderBlockID(projection[lowerBound - 1].id)] == boundaryTurnID {
                lowerBound -= 1
            }
        }

        let range = lowerBound..<upperBound
        let blocks = projection[range].compactMap { block in
            sourceTurnIDs[RenderBlockID(block.id)].map { (block, $0) }
        }
        return (range, blocks)
    }

    var referencedFiles: [FileItem] {
        var seen = Set<String>()
        var result: [FileItem] = []
        for block in projection.reversed() {
            for file in Self.files(in: block) where file.exists {
                if seen.insert(file.fileName.lowercased()).inserted {
                    result.append(file)
                }
            }
        }
        return result
    }

    mutating func renameFileReferences(from oldName: String, to newName: String, directory: URL) {
        let updated = turns.map { $0.replacingFile(named: oldName, with: newName, directory: directory) }
        guard updated != turns else { return }
        turns = updated
        reproject()
    }

    mutating func refreshFiles(_ files: [String: FileItem]) {
        let updated = turns.map { turn in
            turn.mappingFiles { files[$0.fileName] ?? files[$0.fileName.lowercased()] ?? $0.updatingAvailability(.unavailable) }
        }
        guard updated != turns else { return }
        turns = updated
        reproject()
    }

    private static func files(in block: Block) -> [FileItem] {
        switch block.kind {
        case .userText(_, let attachments), .userSkill(_, let attachments):
            attachments
        case .agentContent(let items):
            items.flatMap { item in
                switch item {
                case .artifact(let file): return [file]
                case .shoveler(let shoveler): return shoveler.cards.compactMap(\.artifact)
                case .video(let video): return video.source.artifact.map { [$0] } ?? []
                case .image(let image): return image.source.artifact.map { [$0] } ?? []
                case .text, .progress, .serviceControl, .serviceInspector, .skill: return []
                }
            }
        case .prompt, .thinking, .contextCompaction:
            []
        }
    }

    mutating func apply(_ event: ConversationDocumentEvent) {
        switch event {
        case let .appendUser(intent, attachments, skillInvocation, scheduleName, at, submissionID, id):
            let entry = turns.count
            guard appendUser(intent: intent, attachments: attachments, skillInvocation: skillInvocation, scheduleName: scheduleName, at: at, submissionID: submissionID, id: id) else { return }
            let kind: Block.Kind = if let skillInvocation {
                .userSkill(skillInvocation, attachments: attachments)
            } else {
                .userText(intent, attachments: attachments)
            }
            appendBlock(Block(id: nextBlockID(), createdAt: at, kind: kind, scheduleName: scheduleName), entry: entry)
        case let .beginAgentTurn(at, id):
            beginAgentTurn(at: at, id: id)
        case let .resumeAgentTurn(id):
            resumeAgentTurn(id: id)
            reconcileTail()
        case let .beginGeneration(model, at, id):
            beginGeneration(model: model, at: at, id: id)
        case let .resumeGeneration(id):
            mutateTurn { turn in
                guard let index = turn.generations.indices.last, turn.generations[index].id == id else { return }
                turn.generations[index].outcome = .running
            }
            reconcileTail()
        case let .setGenerationAssistant(assistant):
            setGenerationAssistant(assistant)
        case let .finishGeneration(outcome):
            finishGeneration(outcome)
            reconcileTail()
        case let .appendText(delta, id):
            appendText(delta, id: id)
            let entry = turns.count - 1
            appendText(delta, entry: entry)
        case let .replaceGenerationText(text, id):
            replaceGenerationText(text, id: id)
            reconcileTail()
        case let .beginExecution(source, id):
            beginExecution(source: source, id: id)
        case let .finishExecution(output, isError):
            finishExecution(output: output, isError: isError)
            reconcileTail()
        case let .recordToolExchange(toolCall, result, id):
            recordToolExchange(toolCall, result: result, id: id)
        case let .embedServiceControl(control):
            embedServiceControl(control)
            reconcileTail()
        case let .embedServiceInspector(link):
            embedServiceInspector(link)
            reconcileTail()
        case let .embedShoveler(shoveler):
            embedShoveler(shoveler)
            reconcileTail()
        case let .embedVideo(video):
            embedVideo(video)

        case let .embedImage(image):
            mutateExecution { $0.effects.append(.image(image)) }
            reconcileTail()
        case let .embedFile(file):
            embedFile(file)
            reconcileTail()
        case let .embedSkill(skill):
            embedSkill(skill)
            reconcileTail()
        case let .attachMedia(file):
            attachMedia(file)
        case let .appendInvocation(invocation):
            appendInvocation(invocation)
            reconcileTail()
        case let .recordInvocation(invocation):
            mutateExecution { execution in
                var trace = execution.invocationTrace ?? InvocationTrace()
                if let preview = trace.begin(invocation) { execution.effects.append(.invocation(preview)) }
                execution.invocationTrace = trace
            }
            reconcileTail()
        case let .setInvocationTrace(trace):
            mutateExecution { $0.invocationTrace = trace }
            reconcileTail()
        case let .appendProgress(message):
            appendProgress(message)
            reconcileTail()
        case let .resolveInvocation(id, outcome):
            _ = resolveInvocation(id: id, outcome: outcome)
        case let .redactExecution(values):
            mutateExecution { execution in
                execution.effects = execution.effects.map { effect in
                    guard case .invocation(var invocation) = effect else { return effect }
                    invocation.args = SecretAttempt.redact(invocation.args, values: values)
                    switch invocation.outcome {
                    case .succeeded(let value): invocation.outcome = .succeeded(value.map { SecretAttempt.redact($0, values: values) })
                    case .failed(let message): invocation.outcome = .failed(SecretAttempt.redact(message, values: values))
                    case .running: break
                    }
                    return .invocation(invocation)
                }
            }
            reconcileTail()
        case let .appendReasoning(text, id):
            appendReasoning(text, id: id)
            reconcileTail()
        case let .appendContextCompaction(value, id):
            appendContextCompaction(value, id: id)
            reconcileTail()
        case let .appendPrompt(prompt, choice, id):
            appendPrompt(prompt, choice: choice, id: id)
            reconcileTail()
        case let .resolvePrompt(id, answer, resolution):
            resolvePrompt(id: id, answer: answer, resolution: resolution)
            reconcileTail()
        case let .cancelPrompt(id, answer, resolution):
            cancelPrompt(id: id, answer: answer, resolution: resolution)
            reconcileTail()
        case let .finishAgentTurn(outcome):
            finishAgentTurn(outcome)
            reconcileTail()
        case let .sealLastTurn(at):
            sealLastTurn(at: at)
            reconcileTail()
        case .sealAllTurns:
            sealAllTurns()
            reproject()
        case let .truncate(beforeTurn):
            turns = ConversationFormat.normalize(Array(turns.prefix(beforeTurn)))
            reproject()
        case let .replaceTurns(from, replacement):
            turns = ConversationFormat.normalize(Array(turns.prefix(from)) + replacement)
            reproject()
        }
    }

    private mutating func replayPrompt(_ prompt: AgentPrompt, choice: Bool, id: StepID) {
        let pending = AgentPrompt(
            prompt: prompt.prompt,
            options: prompt.options,
            outcome: .pending,
            permission: prompt.permission
        )
        apply(.appendPrompt(pending, choice: choice, id: id))
        switch prompt.outcome {
        case .pending:
            break
        case let .answered(answer, resolution):
            apply(.resolvePrompt(id: id, answer: answer, resolution: resolution))
        case let .cancelled(answer, resolution):
            apply(.cancelPrompt(id: id, answer: answer, resolution: resolution))
        }
    }

    private mutating func appendUser(
        intent: String,
        attachments: [FileItem],
        skillInvocation: UserSkillInvocation?,
        scheduleName: String?,
        at: Date,
        submissionID: SubmissionID?,
        id: TurnID
    ) -> Bool {
        guard !hasOpenAgentTurn else {
            Self.reject("user-append-during-agent-turn")
            return false
        }
        turns.append(.user(UserTurn(
            intent: intent,
            attachments: attachments,
            at: at,
            submissionID: submissionID,
            skillInvocation: skillInvocation,
            scheduleName: scheduleName
        ), id: id))
        return true
    }

    private mutating func beginAgentTurn(at: Date, id: TurnID = TurnID()) {
        guard !hasOpenAgentTurn else {
            Self.reject("turn-begin-invalid")
            return
        }
        turns.append(.agent(AgentTurn(at: at, generations: [], steps: [], outcome: .running), id: id))
    }

    private mutating func resumeAgentTurn(id: TurnID) {
        guard case .agent(var turn, let existingID) = turns.last,
              existingID == id,
              turn.outcome != .running else {
            Self.reject("turn-resume-invalid")
            return
        }
        turn.outcome = .running
        turns[turns.count - 1] = .agent(turn, id: existingID)
    }

    private mutating func beginGeneration(model: String, at: Date, id: AgentGenerationID = AgentGenerationID()) {
        guard !hasOpenGeneration else {
            Self.reject("generation-begin-invalid")
            return
        }
        mutateTurn { turn in
            turn.generations.append(ModelGeneration(id: id, at: at, model: model, outcome: .running))
        }
    }

    private mutating func setGenerationAssistant(_ assistant: AssistantMessage) {
        mutateTurn { turn in
            guard let index = turn.generations.indices.last,
                  turn.generations[index].outcome == .running else {
                Self.reject("generation-assistant-invalid")
                return
            }
            turn.generations[index].assistantMessage = assistant
        }
    }

    private mutating func finishGeneration(_ outcome: TurnOutcome) {
        guard outcome != .running else {
            Self.reject("generation-finish-running")
            return
        }
        mutateTurn { turn in
            guard let index = turn.generations.indices.last,
                  turn.generations[index].outcome == .running else {
                Self.reject("generation-finish-invalid")
                return
            }
            Self.recoverInterruptedContent(in: &turn, generation: turn.generations[index].id)
            turn.generations[index].outcome = outcome
        }
    }

    private mutating func sealLastTurn(at: Date) {
        if hasOpenGeneration { finishGeneration(.completed(at: at)) }
        finishAgentTurn(.completed(at: at))
    }

    private mutating func sealAllTurns() {
        for index in turns.indices {
            guard case .agent(var turn, let id) = turns[index], turn.outcome == .running else { continue }
            for generationIndex in turn.generations.indices where turn.generations[generationIndex].outcome == .running {
                Self.recoverInterruptedContent(in: &turn, generation: turn.generations[generationIndex].id)
                turn.generations[generationIndex].outcome = .cancelled(at: turn.generations[generationIndex].at)
            }
            turn.outcome = .cancelled(at: turn.at)
            turns[index] = .agent(turn, id: id)
        }
    }

    private mutating func appendReasoning(_ text: String, id: StepID) {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, let generation = openGeneration else {
            if !trimmed.isEmpty { Self.reject("step-append-invalid") }
            return
        }
        mutateTurn { $0.steps.append(Step(id: id, generation: generation.id, kind: .reasoning(trimmed))) }
    }

    private mutating func appendContextCompaction(_ value: ContextCompaction, id: StepID) {
        guard case let .agent(turn, _) = turns.last, let generation = turn.generations.last else {
            Self.reject("context-compaction-append-invalid")
            return
        }
        mutateTurn { $0.steps.append(Step(id: id, generation: generation.id, kind: .contextCompaction(value))) }
    }

    private mutating func appendText(_ delta: String, id: StepID = StepID()) {
        guard !delta.isEmpty, let generation = openGeneration else {
            if !delta.isEmpty { Self.reject("step-append-invalid") }
            return
        }
        mutateTurn { turn in
            if let index = turn.steps.indices.last,
               turn.steps[index].generation == generation.id,
               case let .text(previous) = turn.steps[index].kind {
                turn.steps[index].kind = .text(previous + delta)
            } else {
                turn.steps.append(Step(id: id, generation: generation.id, kind: .text(delta)))
            }
        }
    }

    private mutating func replaceGenerationText(_ text: String, id: StepID) {
        guard let generation = openGeneration else {
            Self.reject("step-replace-invalid")
            return
        }
        mutateTurn { turn in
            let textIndexes = turn.steps.indices.filter { index in
                guard turn.steps[index].generation == generation.id else { return false }
                if case .text = turn.steps[index].kind { return true }
                return false
            }
            let insertionIndex = textIndexes.first ?? turn.steps.endIndex
            let textID = textIndexes.first.map { turn.steps[$0].id } ?? id
            turn.steps.removeAll { step in
                guard step.generation == generation.id else { return false }
                if case .text = step.kind { return true }
                return false
            }
            if !text.isEmpty {
                turn.steps.insert(Step(id: textID, generation: generation.id, kind: .text(text)), at: min(insertionIndex, turn.steps.endIndex))
            }
        }
    }

    private mutating func beginExecution(source: String, id: StepID) {
        appendStep(id: id, kind: .execute(Execution(source: source, effects: [], outcome: .running)))
    }

    private mutating func recordToolExchange(_ toolCall: ToolCall, result: ToolResultMessage, id: StepID) {
        guard let generation = openGeneration else {
            Self.reject("tool-exchange-invalid")
            return
        }
        mutateTurn { turn in
            let candidates = turn.steps.indices.reversed().filter {
                guard turn.steps[$0].generation == generation.id,
                      turn.steps[$0].toolCall == nil else { return false }
                switch turn.steps[$0].kind {
                case .execute, .confirm, .choice: return true
                case .reasoning, .text, .contextCompaction, .wire: return false
                }
            }
            let matching = candidates.first { index in
                switch (toolCall.name, turn.steps[index].kind) {
                case ("execute", .execute), ("run_javascript", .execute), ("ask_user_confirmation", .confirm), ("ask_user_choice", .choice): true
                default: false
                }
            }
            if let index = matching ?? candidates.first {
                turn.steps[index].toolCall = toolCall
                turn.steps[index].toolResult = result
                return
            }
            turn.steps.append(Step(
                id: id,
                generation: generation.id,
                kind: .wire,
                toolCall: toolCall,
                toolResult: result
            ))
        }
    }

    private mutating func appendInvocation(_ invocation: Invocation) {
        mutateExecution { $0.effects.append(.invocation(invocation)) }
    }

    private mutating func appendProgress(_ message: String) {
        mutateExecution { $0.effects.append(.progress(message)) }
    }

    private mutating func resolveInvocation(id: UUID, outcome: Invocation.Outcome) -> Bool {
        guard let generation = openGeneration else {
            Log.session.info("ConversationDocument.resolveInvocation ignored id=\(id) reason=no-open-generation")
            return false
        }
        var resolved = false
        var omitted = false
        mutateTurn { turn in
            for stepIndex in turn.steps.indices.reversed() where turn.steps[stepIndex].generation == generation.id {
                guard case .execute(var execution) = turn.steps[stepIndex].kind else { continue }
                omitted = omitted || (execution.invocationTrace?.omittedCalls ?? 0) > 0
                for effectIndex in execution.effects.indices {
                    guard case .invocation(var invocation) = execution.effects[effectIndex],
                          invocation.id == id,
                          invocation.outcome == .running else { continue }
                    if var trace = execution.invocationTrace {
                        trace.finish(&invocation, outcome: outcome)
                        execution.invocationTrace = trace
                    } else {
                        invocation.outcome = outcome
                    }
                    execution.effects[effectIndex] = .invocation(invocation)
                    turn.steps[stepIndex].kind = .execute(execution)
                    resolved = true
                    return
                }
            }
        }
        if !resolved, !omitted {
            Log.session.info("ConversationDocument.resolveInvocation ignored id=\(id) reason=settled")
        }
        return resolved
    }

    private mutating func embedServiceControl(_ control: ServiceControl) {
        mutateExecution { $0.effects.append(.serviceControl(control)) }
    }

    private mutating func embedServiceInspector(_ link: ServiceInspectorLink) {
        mutateExecution { $0.effects.append(.serviceInspector(link)) }
    }

    private mutating func embedShoveler(_ shoveler: Shoveler) {
        mutateExecution { $0.effects.append(.shoveler(shoveler)) }
    }

    private mutating func embedVideo(_ video: VideoWidget) {
        mutateExecution { $0.effects.append(.video(video)) }
    }

    private mutating func embedFile(_ file: FileItem) {
        upsertExecutionEffect(.artifact(file)) { effect in
            guard case let .artifact(existing) = effect else { return false }
            return existing.fileName.caseInsensitiveCompare(file.fileName) == .orderedSame
        }
    }

    private mutating func embedSkill(_ skill: Skill) {
        upsertExecutionEffect(.skill(skill)) { effect in
            guard case let .skill(existing) = effect else { return false }
            return existing.name.caseInsensitiveCompare(skill.name) == .orderedSame
        }
    }

    private mutating func upsertExecutionEffect(
        _ effect: ExecutionEffect,
        matching isMatch: (ExecutionEffect) -> Bool
    ) {
        mutateExecution { execution in
            if let index = execution.effects.lastIndex(where: isMatch) {
                execution.effects[index] = effect
            } else {
                execution.effects.append(effect)
            }
        }
    }

    private mutating func attachMedia(_ file: FileItem) {
        mutateExecution { $0.effects.append(.media(file)) }
    }

    private mutating func finishExecution(output: String, isError: Bool) {
        mutateExecution { execution in
            for index in execution.effects.indices {
                guard case .invocation(var invocation) = execution.effects[index], invocation.outcome == .running else { continue }
                let outcome = Invocation.Outcome.failed("Execution finished before the invocation completed")
                invocation.outcome = outcome
                execution.effects[index] = .invocation(invocation)
            }
            if let trace = execution.invocationTrace {
                Log.session.info("Conversation.invocation trace completed recorded=\(trace.recordedCalls) omitted=\(trace.omittedCalls) previewBytes=\(trace.previewBytes)")
            }
            execution.outcome = isError ? .failed(output: output) : .succeeded(output: output)
        }
    }

    private mutating func appendPrompt(_ prompt: AgentPrompt, choice: Bool, id: StepID) {
        appendStep(id: id, kind: choice ? .choice(prompt) : .confirm(prompt))
    }

    private mutating func resolvePrompt(id: StepID, answer: String, resolution: String? = nil) {
        finishPrompt(id: id, outcome: .answered(answer: answer, resolution: resolution))
    }

    private mutating func cancelPrompt(id: StepID, answer: String, resolution: String?) {
        finishPrompt(id: id, outcome: .cancelled(answer: answer, resolution: resolution))
    }

    private mutating func finishAgentTurn(_ outcome: TurnOutcome) {
        guard outcome != .running else {
            Self.reject("turn-finish-running")
            return
        }
        guard !hasOpenGeneration else {
            Self.reject("turn-finish-generation-open")
            return
        }
        guard case .agent(var turn, let id) = turns.last, turn.outcome == .running else {
            Self.reject("turn-finish-invalid")
            return
        }
        turn.outcome = outcome
        turns[turns.count - 1] = .agent(turn, id: id)
    }

    private var openGeneration: ModelGeneration? {
        guard case let .agent(turn, _) = turns.last,
              turn.outcome == .running,
              let generation = turn.generations.last,
              generation.outcome == .running else { return nil }
        return generation
    }

    private mutating func appendStep(id: StepID, kind: Step.Kind) {
        guard let generation = openGeneration else {
            Self.reject("step-append-invalid")
            return
        }
        mutateTurn { $0.steps.append(Step(id: id, generation: generation.id, kind: kind)) }
    }

    private mutating func finishPrompt(id: StepID, outcome: PromptOutcome) {
        mutateTurn { turn in
            guard let index = turn.steps.firstIndex(where: { $0.id == id }) else {
                Self.reject("prompt-finish-invalid")
                return
            }
            switch turn.steps[index].kind {
            case var .confirm(prompt) where prompt.outcome == .pending:
                prompt.outcome = outcome
                turn.steps[index].kind = .confirm(prompt)
            case var .choice(prompt) where prompt.outcome == .pending:
                prompt.outcome = outcome
                turn.steps[index].kind = .choice(prompt)
            case .reasoning, .text, .execute, .confirm, .choice, .contextCompaction, .wire:
                Self.reject("prompt-finish-invalid")
            }
        }
    }

    private mutating func mutateTurn(_ body: (inout AgentTurn) -> Void) {
        guard case .agent(var turn, let id) = turns.last, turn.outcome == .running else {
            Self.reject("turn-mutation-invalid")
            return
        }
        body(&turn)
        turns[turns.count - 1] = .agent(turn, id: id)
    }

    private mutating func mutateExecution(_ body: (inout Execution) -> Void) {
        guard let generation = openGeneration else {
            Self.reject("execution-mutation-invalid")
            return
        }
        mutateTurn { turn in
            guard let index = Self.openExecutionIndex(in: turn, generation: generation.id),
                  case .execute(var execution) = turn.steps[index].kind else {
                Self.reject("execution-mutation-invalid")
                return
            }
            body(&execution)
            turn.steps[index].kind = .execute(execution)
        }
    }

    private static func openExecutionIndex(in turn: AgentTurn, generation: AgentGenerationID) -> Int? {
        turn.steps.lastIndex { step in
            guard step.generation == generation,
                  case let .execute(execution) = step.kind else { return false }
            return execution.outcome == .running
        }
    }

    private static func recoverInterruptedContent(in turn: inout AgentTurn, generation: AgentGenerationID) {
        reconcileMaterializedContent(in: &turn, generation: generation)
        for index in turn.steps.indices where turn.steps[index].generation == generation {
            switch turn.steps[index].kind {
            case .execute(var execution):
                if execution.outcome == .running {
                    execution.outcome = .failed(output: "Interrupted")
                }
                for effectIndex in execution.effects.indices {
                    guard case .invocation(var invocation) = execution.effects[effectIndex], invocation.outcome == .running else { continue }
                    invocation.outcome = .failed("Interrupted")
                    execution.effects[effectIndex] = .invocation(invocation)
                }
                turn.steps[index].kind = .execute(execution)
            case .confirm(var prompt):
                if prompt.outcome == .pending {
                    prompt.outcome = .cancelled(answer: "The user stopped before answering.", resolution: "Stopped")
                }
                turn.steps[index].kind = .confirm(prompt)
            case .choice(var prompt):
                if prompt.outcome == .pending {
                    prompt.outcome = .cancelled(answer: "The user stopped before answering.", resolution: "Stopped")
                }
                turn.steps[index].kind = .choice(prompt)
            case .reasoning, .text, .contextCompaction, .wire:
                break
            }
        }
    }

    private struct Materialization {
        let completesExecution: Bool
    }

    private static func reconcileMaterializedContent(in turns: inout [Turn]) {
        for index in turns.indices {
            guard case .agent(var turn, let id) = turns[index] else { continue }
            for generation in turn.generations {
                reconcileMaterializedContent(in: &turn, generation: generation.id)
            }
            turns[index] = .agent(turn, id: id)
        }
    }

    private static func reconcileMaterializedContent(in turn: inout AgentTurn, generation: AgentGenerationID) {
        let steps = turn.steps
        for stepIndex in turn.steps.indices where turn.steps[stepIndex].generation == generation {
            guard case .execute(var execution) = turn.steps[stepIndex].kind else { continue }
            var completesExecution = false
            for effectIndex in execution.effects.indices {
                guard case .invocation(var invocation) = execution.effects[effectIndex] else { continue }
                let materialization = materialization(
                    for: invocation,
                    after: effectIndex,
                    in: stepIndex,
                    generation: generation,
                    steps: steps
                )
                if let materialization { completesExecution = completesExecution || materialization.completesExecution }
                if materialization != nil {
                    switch invocation.outcome {
                    case .running:
                        invocation.outcome = .succeeded(nil)
                        Log.session.info("ConversationDocument.recover materialized invocation=\(invocation.name) id=\(invocation.id)")
                    case let .failed(error) where error == "Interrupted":
                        invocation.outcome = .succeeded(nil)
                        Log.session.info("ConversationDocument.recover materialized invocation=\(invocation.name) id=\(invocation.id)")
                    case .succeeded, .failed:
                        break
                    }
                }
                execution.effects[effectIndex] = .invocation(invocation)
            }
            let invocations = execution.effects.compactMap { effect -> Invocation? in
                if case let .invocation(invocation) = effect { return invocation }
                return nil
            }
            let allSucceeded = !invocations.isEmpty && invocations.allSatisfy {
                if case .succeeded = $0.outcome { return true }
                return false
            }
            let interrupted: Bool
            switch execution.outcome {
            case .running: interrupted = true
            case let .failed(output): interrupted = output == "Interrupted"
            case .succeeded: interrupted = false
            }
            if interrupted, completesExecution, allSucceeded {
                execution.outcome = .succeeded(output: "[]")
                Log.session.info("ConversationDocument.recover materialized execution step=\(turn.steps[stepIndex].id)")
            }
            turn.steps[stepIndex].kind = .execute(execution)
        }
    }

    private static func materialization(
        for invocation: Invocation,
        after effectIndex: Int,
        in stepIndex: Int,
        generation: AgentGenerationID,
        steps: [Step]
    ) -> Materialization? {
        guard Actions.builtIn.contains(invocation.name) || Actions.retired.contains(invocation.name) else { return nil }
        let filename = invocation.args.objectValue?["filename"]?.stringValue
        let domain = invocation.args.objectValue?["domain"]?.stringValue
        for index in stepIndex..<steps.count where steps[index].generation == generation {
            guard case let .execute(execution) = steps[index].kind else { continue }
            let start = index == stepIndex ? effectIndex + 1 : 0
            for effect in execution.effects.dropFirst(start) {
                switch effect {
                case let .artifact(file):
                    guard invocation.name == "ox.artifact.present",
                          let filename,
                          file.fileName.caseInsensitiveCompare(filename) == .orderedSame else { continue }
                    let completed: Bool
                    if index != stepIndex, execution.source.isEmpty, case .succeeded = execution.outcome {
                        completed = true
                    } else {
                        completed = false
                    }
                    return Materialization(completesExecution: completed)
                case let .serviceControl(control):
                    guard let domain else { continue }
                    if invocation.name == Actions.serviceLogin, case .login(let controlDomain, _) = control, controlDomain == domain {
                        return Materialization(completesExecution: true)
                    }
                    if invocation.name == Actions.serviceSolve, case .botControl(let controlDomain, _, _) = control, controlDomain == domain {
                        return Materialization(completesExecution: true)
                    }
                    if invocation.name == Actions.servicePayment, case .payment(let controlDomain, _, _) = control, controlDomain == domain {
                        return Materialization(completesExecution: true)
                    }
                case .serviceInspector:
                    continue
                case .shoveler:
                    guard invocation.name == Actions.widgetShoveler else { continue }
                    return Materialization(completesExecution: true)
                case .video:
                    guard invocation.name == Actions.widgetVideo else { continue }
                    return Materialization(completesExecution: true)
                case .image:
                    guard invocation.name == Actions.widgetImage else { continue }
                    return Materialization(completesExecution: true)
                case .invocation:
                    return nil
                case .progress:
                    continue
                case .media:
                    continue
                case .skill:
                    continue
                }
            }
        }
        return nil
    }

    private mutating func nextBlockID() -> UUID {
        defer { nextBlockOrdinal += 1 }
        return StableID.uuid("\(nextBlockOrdinal)")
    }

    private mutating func appendText(_ delta: String, entry: Int) {
        guard let block = projection.indices.last else {
            projection.append(Block(id: nextBlockID(), createdAt: currentGenerationAt, kind: .agentContent([.text(delta)])))
            sourceTurnIDs[RenderBlockID(projection.last!.id)] = turns[entry].id
            return
        }
        guard case .agentContent(var items) = projection[block].kind else {
            projection.append(Block(id: nextBlockID(), createdAt: currentGenerationAt, kind: .agentContent([.text(delta)])))
            sourceTurnIDs[RenderBlockID(projection.last!.id)] = turns[entry].id
            return
        }
        if let item = items.indices.last, case let .text(text) = items[item] {
            items[item] = .text(text + delta)
        } else {
            items.append(.text(delta))
        }
        projection[block].kind = .agentContent(items)
    }

    private mutating func reproject() {
        let projected = ConversationProjection.renderWithSource(turns, ordinalOffset: firstBlockOrdinal)
        projection = projected.map(\.0)
        sourceTurnIDs = Dictionary(uniqueKeysWithValues: projected.map { block, entry in
            (RenderBlockID(block.id), turns[entry].id)
        })
        nextBlockOrdinal = firstBlockOrdinal + projection.count
        fileReferencesRevision = UUID()
    }

    private mutating func reconcileTail() {
        guard !turns.isEmpty else { return }
        var entryStart = turns.count - 1
        while entryStart > 0 {
            guard case .agent(_, _) = turns[entryStart - 1] else { break }
            entryStart -= 1
        }
        let tailTurnIDs = Set(turns[entryStart...].map(\.id))
        var blockStart = projection.endIndex
        while blockStart > projection.startIndex,
              let turnID = sourceTurnIDs[RenderBlockID(projection[blockStart - 1].id)],
              tailTurnIDs.contains(turnID) {
            blockStart -= 1
        }
        let projected = ConversationProjection.renderWithSource(
            Array(turns[entryStart...]),
            turnOffset: entryStart,
            ordinalOffset: firstBlockOrdinal + blockStart
        )
        let previousFiles = projection[blockStart...].flatMap(Self.files(in:))
        for block in projection[blockStart...] { sourceTurnIDs[RenderBlockID(block.id)] = nil }
        projection.replaceSubrange(blockStart..<projection.endIndex, with: projected.map(\.0))
        for (block, entry) in projected { sourceTurnIDs[RenderBlockID(block.id)] = turns[entry].id }
        nextBlockOrdinal = firstBlockOrdinal + projection.count
        if projection[blockStart...].flatMap(Self.files(in:)) != previousFiles { fileReferencesRevision = UUID() }
    }

    private mutating func appendBlock(_ block: Block, entry: Int) {
        projection.append(block)
        sourceTurnIDs[RenderBlockID(block.id)] = turns[entry].id
        if !Self.files(in: block).isEmpty { fileReferencesRevision = UUID() }
    }

    private func validateIDs() {
        var ids = Set<UUID>()
        var count = 0
        for turnValue in turns {
            count += 1
            ids.insert(turnValue.id.rawValue)
            guard case let .agent(turn, _) = turnValue else { continue }
            for step in turn.steps {
                count += 1
                ids.insert(step.id.rawValue)
            }
        }
        guard ids.count != count else { return }
        Log.session.error("ConversationDocument.duplicate-id ids=\(ids.count) records=\(count)")
    }

    private static func reject(_ event: String) {
        Log.session.error("ConversationDocument.reject event=\(event)")
    }
}

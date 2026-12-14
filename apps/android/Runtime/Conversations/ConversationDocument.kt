package ai.openox.ox.runtime.conversations

import ai.openox.ox.diagnostics.OxLog
import ai.openox.ox.runtime.agent.AssistantMessage
import ai.openox.ox.runtime.agent.ToolCall
import ai.openox.ox.runtime.agent.ToolResultMessage
import ai.openox.ox.runtime.files.FileItem
import ai.openox.ox.runtime.services.ServiceControl
import ai.openox.ox.runtime.vm.Actions
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive

/** Edits to a conversation document, as iOS ConversationDocumentEvent. */
sealed interface ConversationDocumentEvent {
    data class AppendUser(
        val intent: String, val attachments: List<FileItem>, val skillInvocation: UserSkillInvocation? = null,
        val at: Double, val submissionID: SubmissionID? = null, val id: TurnID = TurnID(),
    ) : ConversationDocumentEvent
    data class BeginAgentTurn(val at: Double, val id: TurnID = TurnID()) : ConversationDocumentEvent
    data class ResumeAgentTurn(val id: TurnID) : ConversationDocumentEvent
    data class BeginGeneration(val model: String, val at: Double, val id: AgentGenerationID = AgentGenerationID()) : ConversationDocumentEvent
    data class ResumeGeneration(val id: AgentGenerationID) : ConversationDocumentEvent
    data class SetGenerationAssistant(val assistant: AssistantMessage) : ConversationDocumentEvent
    data class FinishGeneration(val outcome: TurnOutcome) : ConversationDocumentEvent
    data class AppendText(val delta: String, val id: StepID = StepID()) : ConversationDocumentEvent
    data class ReplaceGenerationText(val text: String, val id: StepID = StepID()) : ConversationDocumentEvent
    data class BeginExecution(val source: String, val id: StepID = StepID()) : ConversationDocumentEvent
    data class Execution(val id: StepID, val event: ExecutionEvent) : ConversationDocumentEvent
    data class RecordToolExchange(val call: ToolCall, val result: ToolResultMessage, val id: StepID = StepID()) : ConversationDocumentEvent
    data class ResolveInvocation(val id: String, val outcome: Invocation.Outcome) : ConversationDocumentEvent
    data class AppendReasoning(val text: String, val id: StepID = StepID()) : ConversationDocumentEvent
    data class AppendContextCompaction(val value: ContextCompaction, val id: StepID = StepID()) : ConversationDocumentEvent
    data class AppendPrompt(val prompt: AgentPrompt, val choice: Boolean, val id: StepID = StepID()) : ConversationDocumentEvent
    data class ResolvePrompt(val id: StepID, val answer: String, val resolution: String?) : ConversationDocumentEvent
    data class CancelPrompt(val id: StepID, val answer: String, val resolution: String?) : ConversationDocumentEvent
    data class FinishAgentTurn(val outcome: TurnOutcome) : ConversationDocumentEvent
    data class SealLastTurn(val at: Double) : ConversationDocumentEvent
    data object SealAllTurns : ConversationDocumentEvent
    data class Truncate(val beforeTurn: Int) : ConversationDocumentEvent
    data class ReplaceTurns(val from: Int, val turns: List<Turn>) : ConversationDocumentEvent
}

sealed interface ExecutionEvent {
    data class Embed(val effect: ExecutionEffect) : ExecutionEvent
    data class RecordInvocation(val invocation: Invocation) : ExecutionEvent
    data class SetInvocationTrace(val trace: InvocationTrace) : ExecutionEvent
    data class Redact(val values: Set<String>) : ExecutionEvent
    data class Finish(val output: String, val isError: Boolean) : ExecutionEvent
}

/**
 * A conversation's turns and their rendered blocks, as iOS ConversationDocument. Android reprojects all blocks after
 * each edit; iOS reprojects only the trailing agent turns, which yields the same blocks.
 */
class ConversationDocument(turns: List<Turn> = emptyList(), firstBlockOrdinal: Int = 0) {
    var turns: List<Turn> = reconcileMaterializedContent(ConversationFormat.normalize(turns))
        private set
    var projection: List<Block> = emptyList()
        private set
    var sourceTurnIDs: Map<RenderBlockID, TurnID> = emptyMap()
        private set
    var firstBlockOrdinal = firstBlockOrdinal
        private set

    init {
        reproject()
        validateIDs()
    }

    val blockCount: Int get() = projection.size

    val turnEnding: ConversationMeta.TurnEnding?
        get() = when ((turns.lastOrNull() as? Turn.Agent)?.turn?.outcome) {
            is TurnOutcome.Cancelled -> ConversationMeta.TurnEnding.Stopped
            is TurnOutcome.Failed -> ConversationMeta.TurnEnding.Failed
            else -> null
        }

    val hasOpenAgentTurn: Boolean get() = (turns.lastOrNull() as? Turn.Agent)?.turn?.outcome == TurnOutcome.Running

    val hasOpenGeneration: Boolean get() = openGeneration != null

    private val openGeneration: ModelGeneration?
        get() {
            val turn = (turns.lastOrNull() as? Turn.Agent)?.turn ?: return null
            if (turn.outcome != TurnOutcome.Running) return null
            return turn.generations.lastOrNull()?.takeIf { it.outcome == TurnOutcome.Running }
        }

    val openExecutionID: StepID?
        get() {
            val generation = openGeneration ?: return null
            val turn = (turns.last() as Turn.Agent).turn
            return openExecutionIndex(turn, generation.id)?.let { turn.steps[it].id }
        }

    val lastAgentTurnID: TurnID? get() = (turns.lastOrNull() as? Turn.Agent)?.id

    val lastGenerationID: AgentGenerationID? get() = (turns.lastOrNull() as? Turn.Agent)?.turn?.generations?.lastOrNull()?.id

    val preview: String?
        get() = turns.filterIsInstance<Turn.User>().firstNotNullOfOrNull { turn ->
            (turn.turn.skillInvocation?.displayTitle ?: turn.turn.intent).trim().takeIf { it.isNotEmpty() }?.take(60)
        }

    val lastUserMessageAt: Double? get() = turns.lastOrNull { it is Turn.User }?.at

    val runningAgentTurnIndex: Int? get() = turns.indexOfLast { it is Turn.Agent && it.turn.outcome == TurnOutcome.Running }.takeIf { it >= 0 }

    fun blocksWithTurnID(): List<Pair<Block, TurnID>> = projection.mapNotNull { block -> sourceTurnIDs[RenderBlockID(block.id)]?.let { block to it } }

    fun blocksWithTurn(): List<Pair<Block, Int>> {
        val indexes = turns.withIndex().associate { it.value.id to it.index }
        return projection.mapNotNull { block -> sourceTurnIDs[RenderBlockID(block.id)]?.let(indexes::get)?.let { block to it } }
    }

    fun turnIndex(containingBlock: String): Int? = blocksWithTurn().firstOrNull { it.first.id == containingBlock }?.second

    fun lastUserTurn(through: Int): Pair<Int, UserTurn>? =
        (through downTo 0).firstNotNullOfOrNull { index -> (turns.getOrNull(index) as? Turn.User)?.let { index to it.turn } }

    fun lastUserTurnIndex(submissionID: SubmissionID): Int? =
        turns.indexOfLast { it is Turn.User && it.turn.submissionID == submissionID }.takeIf { it >= 0 }

    fun firstBlockID(submissionID: String): String? {
        val turnID = turns.lastOrNull { it is Turn.User && it.turn.submissionID?.rawValue == submissionID }?.id ?: return null
        return projection.asReversed().dropWhile { sourceTurnIDs[RenderBlockID(it.id)] != turnID }
            .takeWhile { sourceTurnIDs[RenderBlockID(it.id)] == turnID }.lastOrNull()?.id
    }

    fun responseText(submissionID: SubmissionID): String {
        val userIndex = turns.indexOfFirst { it is Turn.User && it.turn.submissionID == submissionID }
        val agent = (turns.getOrNull(userIndex + 1) as? Turn.Agent)?.turn ?: return ""
        return agent.steps.mapNotNull { (it.kind as? Step.Kind.Text)?.text }.joinToString("\n\n").trim()
    }

    fun runningExecution(id: StepID): Execution? {
        val generation = openGeneration ?: return null
        val turn = (turns.last() as Turn.Agent).turn
        return openExecutionIndex(turn, generation.id, id)?.let { (turn.steps[it].kind as Step.Kind.Execute).execution }
    }

    val latestAgentRenamedTitle: String?
        get() {
            for (turn in turns.asReversed()) {
                val agent = (turn as? Turn.Agent)?.turn ?: continue
                for (step in agent.steps.asReversed()) {
                    val execution = (step.kind as? Step.Kind.Execute)?.execution ?: continue
                    for (effect in execution.effects.asReversed()) {
                        val invocation = (effect as? ExecutionEffect.Invocation)?.invocation ?: continue
                        if (invocation.name != Actions.appRenameConversation) continue
                        val value = (invocation.outcome as? Invocation.Outcome.Succeeded)?.value as? JsonObject ?: continue
                        if ((value["renamed"] as? JsonPrimitive)?.content != "true") continue
                        return value["title"].string()
                    }
                }
            }
            return null
        }

    /** Every file the transcript shows, newest first and unique by name, as iOS referencedFiles. */
    val referencedFiles: List<FileItem>
        get() = projection.asReversed().flatMap(::files).distinctBy { it.fileName.lowercase() }.filter { it.availability != FileItem.Availability.Unavailable }

    fun prependOlder(older: ConversationDocument): Boolean {
        val reserved = turns.map { it.id }.toSet()
        if (older.firstBlockOrdinal + older.blockCount != firstBlockOrdinal || older.turns.any { it.id in reserved }) return false
        val combined = ConversationDocument(older.turns + turns, older.firstBlockOrdinal)
        if (combined.projection.drop(older.blockCount) != projection) return false
        turns = combined.turns
        firstBlockOrdinal = combined.firstBlockOrdinal
        projection = combined.projection
        sourceTurnIDs = combined.sourceTurnIDs
        return true
    }

    fun refreshFiles(files: Map<String, FileItem>) {
        val updated = turns.map { turn -> turn.mappingFiles { files[it.fileName] ?: files[it.fileName.lowercase()] ?: it.updatingAvailability(FileItem.Availability.Unavailable) } }
        if (updated == turns) return
        turns = updated
        reproject()
    }

    fun apply(event: ConversationDocumentEvent) {
        when (event) {
            is ConversationDocumentEvent.AppendUser -> {
                if (hasOpenAgentTurn) return reject("user-append-during-agent-turn")
                turns = turns + Turn.User(UserTurn(event.intent, event.attachments, event.at, event.submissionID, event.skillInvocation), event.id)
            }
            is ConversationDocumentEvent.BeginAgentTurn -> {
                if (hasOpenAgentTurn) return reject("turn-begin-invalid")
                turns = turns + Turn.Agent(AgentTurn(event.at, emptyList(), emptyList(), TurnOutcome.Running), event.id)
            }
            is ConversationDocumentEvent.ResumeAgentTurn -> {
                val last = turns.lastOrNull() as? Turn.Agent
                if (last == null || last.id != event.id || last.turn.outcome == TurnOutcome.Running) return reject("turn-resume-invalid")
                turns = turns.dropLast(1) + last.copy(turn = last.turn.copy(outcome = TurnOutcome.Running))
            }
            is ConversationDocumentEvent.BeginGeneration -> {
                if (hasOpenGeneration) return reject("generation-begin-invalid")
                mutateTurn { it.copy(generations = it.generations + ModelGeneration(event.id, event.at, event.model, TurnOutcome.Running)) }
            }
            is ConversationDocumentEvent.ResumeGeneration -> mutateTurn { turn ->
                val last = turn.generations.lastOrNull()
                if (last?.id != event.id) turn else turn.copy(generations = turn.generations.dropLast(1) + last.copy(outcome = TurnOutcome.Running))
            }
            is ConversationDocumentEvent.SetGenerationAssistant -> mutateTurn { turn ->
                val last = turn.generations.lastOrNull()
                if (last?.outcome != TurnOutcome.Running) turn.also { reject("generation-assistant-invalid") }
                else turn.copy(generations = turn.generations.dropLast(1) + last.copy(assistantMessage = event.assistant))
            }
            is ConversationDocumentEvent.FinishGeneration -> finishGeneration(event.outcome)
            is ConversationDocumentEvent.AppendText -> {
                val generation = openGeneration ?: return if (event.delta.isNotEmpty()) reject("step-append-invalid") else Unit
                if (event.delta.isEmpty()) return
                mutateTurn { turn ->
                    val last = turn.steps.lastOrNull()
                    val previous = (last?.kind as? Step.Kind.Text)?.takeIf { last.generation == generation.id }
                    if (previous != null) turn.copy(steps = turn.steps.dropLast(1) + last.copy(kind = Step.Kind.Text(previous.text + event.delta)))
                    else turn.copy(steps = turn.steps + Step(event.id, generation.id, Step.Kind.Text(event.delta)))
                }
            }
            is ConversationDocumentEvent.ReplaceGenerationText -> {
                val generation = openGeneration ?: return reject("step-replace-invalid")
                mutateTurn { turn ->
                    val isText = { step: Step -> step.generation == generation.id && step.kind is Step.Kind.Text }
                    val first = turn.steps.indexOfFirst(isText)
                    val textID = turn.steps.getOrNull(first)?.id ?: event.id
                    val kept = turn.steps.filterNot(isText).toMutableList()
                    if (event.text.isNotEmpty()) kept.add(minOf(if (first >= 0) first else kept.size, kept.size), Step(textID, generation.id, Step.Kind.Text(event.text)))
                    turn.copy(steps = kept)
                }
            }
            is ConversationDocumentEvent.BeginExecution -> appendStep(event.id, Step.Kind.Execute(Execution(event.source, emptyList(), ExecutionOutcome.Running)))
            is ConversationDocumentEvent.Execution -> applyExecution(event.event, event.id)
            is ConversationDocumentEvent.RecordToolExchange -> recordToolExchange(event.call, event.result, event.id)
            is ConversationDocumentEvent.ResolveInvocation -> resolveInvocation(event.id, event.outcome)
            is ConversationDocumentEvent.AppendReasoning -> {
                val trimmed = event.text.trim()
                val generation = openGeneration ?: return if (trimmed.isNotEmpty()) reject("step-append-invalid") else Unit
                if (trimmed.isEmpty()) return
                mutateTurn { it.copy(steps = it.steps + Step(event.id, generation.id, Step.Kind.Reasoning(trimmed))) }
            }
            is ConversationDocumentEvent.AppendContextCompaction -> {
                val generation = (turns.lastOrNull() as? Turn.Agent)?.turn?.generations?.lastOrNull() ?: return reject("context-compaction-append-invalid")
                mutateTurn { it.copy(steps = it.steps + Step(event.id, generation.id, Step.Kind.Compaction(event.value))) }
            }
            is ConversationDocumentEvent.AppendPrompt -> appendStep(event.id, if (event.choice) Step.Kind.Choice(event.prompt) else Step.Kind.Confirm(event.prompt))
            is ConversationDocumentEvent.ResolvePrompt -> finishPrompt(event.id, PromptOutcome.Answered(event.answer, event.resolution))
            is ConversationDocumentEvent.CancelPrompt -> finishPrompt(event.id, PromptOutcome.Cancelled(event.answer, event.resolution))
            is ConversationDocumentEvent.FinishAgentTurn -> finishAgentTurn(event.outcome)
            is ConversationDocumentEvent.SealLastTurn -> {
                if (hasOpenGeneration) finishGeneration(TurnOutcome.Completed(event.at))
                finishAgentTurn(TurnOutcome.Completed(event.at))
            }
            ConversationDocumentEvent.SealAllTurns -> turns = turns.map { turn ->
                if (turn !is Turn.Agent || turn.turn.outcome != TurnOutcome.Running) return@map turn
                var agent = turn.turn
                for (generation in agent.generations.filter { it.outcome == TurnOutcome.Running }) {
                    agent = recoverInterruptedContent(agent, generation.id)
                    agent = agent.copy(generations = agent.generations.map { if (it.id == generation.id) it.copy(outcome = TurnOutcome.Cancelled(it.at)) else it })
                }
                turn.copy(turn = agent.copy(outcome = TurnOutcome.Cancelled(agent.at)))
            }
            is ConversationDocumentEvent.Truncate -> turns = ConversationFormat.normalize(turns.take(event.beforeTurn))
            is ConversationDocumentEvent.ReplaceTurns -> turns = ConversationFormat.normalize(turns.take(event.from) + event.turns)
        }
        reproject()
    }

    private fun finishGeneration(outcome: TurnOutcome) {
        if (outcome == TurnOutcome.Running) return reject("generation-finish-running")
        mutateTurn { turn ->
            val last = turn.generations.lastOrNull()
            if (last?.outcome != TurnOutcome.Running) return@mutateTurn turn.also { reject("generation-finish-invalid") }
            val recovered = recoverInterruptedContent(turn, last.id)
            recovered.copy(generations = recovered.generations.dropLast(1) + last.copy(outcome = outcome))
        }
    }

    private fun finishAgentTurn(outcome: TurnOutcome) {
        if (outcome == TurnOutcome.Running) return reject("turn-finish-running")
        if (hasOpenGeneration) return reject("turn-finish-generation-open")
        val last = turns.lastOrNull() as? Turn.Agent
        if (last == null || last.turn.outcome != TurnOutcome.Running) return reject("turn-finish-invalid")
        turns = turns.dropLast(1) + last.copy(turn = last.turn.copy(outcome = outcome))
    }

    private fun appendStep(id: StepID, kind: Step.Kind) {
        val generation = openGeneration ?: return reject("step-append-invalid")
        mutateTurn { it.copy(steps = it.steps + Step(id, generation.id, kind)) }
    }

    private fun finishPrompt(id: StepID, outcome: PromptOutcome) = mutateTurn { turn ->
        val index = turn.steps.indexOfFirst { it.id == id }
        val step = turn.steps.getOrNull(index)
        val kind = when (val current = step?.kind) {
            is Step.Kind.Confirm -> if (current.prompt.outcome == PromptOutcome.Pending) Step.Kind.Confirm(current.prompt.copy(outcome = outcome)) else null
            is Step.Kind.Choice -> if (current.prompt.outcome == PromptOutcome.Pending) Step.Kind.Choice(current.prompt.copy(outcome = outcome)) else null
            else -> null
        } ?: return@mutateTurn turn.also { reject("prompt-finish-invalid") }
        turn.copy(steps = turn.steps.toMutableList().apply { set(index, step!!.copy(kind = kind)) })
    }

    private fun recordToolExchange(call: ToolCall, result: ToolResultMessage, id: StepID) {
        val generation = openGeneration ?: return reject("tool-exchange-invalid")
        mutateTurn { turn ->
            val candidates = turn.steps.indices.reversed().filter { index ->
                val step = turn.steps[index]
                step.generation == generation.id && step.toolCall == null &&
                    (step.kind is Step.Kind.Execute || step.kind is Step.Kind.Confirm || step.kind is Step.Kind.Choice)
            }
            val matching = candidates.firstOrNull { index ->
                when (turn.steps[index].kind) {
                    is Step.Kind.Execute -> call.name == "execute" || call.name == "run_javascript"
                    is Step.Kind.Confirm -> call.name == "ask_user_confirmation"
                    is Step.Kind.Choice -> call.name == "ask_user_choice"
                    else -> false
                }
            } ?: candidates.firstOrNull()
            if (matching != null) turn.copy(steps = turn.steps.toMutableList().apply { set(matching, this[matching].copy(toolCall = call, toolResult = result)) })
            else turn.copy(steps = turn.steps + Step(id, generation.id, Step.Kind.Wire, call, result))
        }
    }

    private fun resolveInvocation(id: String, outcome: Invocation.Outcome) {
        val generation = openGeneration ?: return OxLog.info("conversationDocument.resolveInvocation.ignored", "reason" to "no-open-generation")
        var resolved = false
        mutateTurn { turn ->
            val steps = turn.steps.toMutableList()
            for (stepIndex in steps.indices.reversed()) {
                if (resolved) break
                val step = steps[stepIndex]
                if (step.generation != generation.id) continue
                var execution = (step.kind as? Step.Kind.Execute)?.execution ?: continue
                val effectIndex = execution.effects.indexOfFirst { it is ExecutionEffect.Invocation && it.invocation.id == id && it.invocation.isRunning }
                if (effectIndex < 0) continue
                val invocation = (execution.effects[effectIndex] as ExecutionEffect.Invocation).invocation
                val finished = execution.invocationTrace?.let { trace ->
                    val (next, value) = trace.finish(invocation, outcome)
                    execution = execution.copy(invocationTrace = next)
                    value
                } ?: invocation.copy(outcome = outcome)
                execution = execution.copy(effects = execution.effects.toMutableList().apply { set(effectIndex, ExecutionEffect.Invocation(finished)) })
                steps[stepIndex] = step.copy(kind = Step.Kind.Execute(execution))
                resolved = true
            }
            turn.copy(steps = steps)
        }
    }

    private fun applyExecution(event: ExecutionEvent, id: StepID) = mutateExecution(id) { execution ->
        when (event) {
            is ExecutionEvent.Embed -> {
                val index = replacedEffectIndex(event.effect, execution.effects)
                execution.copy(effects = if (index != null) execution.effects.toMutableList().apply { set(index, event.effect) } else execution.effects + event.effect)
            }
            is ExecutionEvent.RecordInvocation -> {
                val (trace, preview) = (execution.invocationTrace ?: InvocationTrace()).begin(event.invocation)
                execution.copy(invocationTrace = trace, effects = execution.effects + listOfNotNull(preview?.let { ExecutionEffect.Invocation(it) }))
            }
            is ExecutionEvent.SetInvocationTrace -> execution.copy(invocationTrace = event.trace)
            is ExecutionEvent.Redact -> execution.copy(effects = execution.effects.map { effect ->
                if (effect !is ExecutionEffect.Invocation) return@map effect
                val invocation = effect.invocation
                fun redact(text: String) = ai.openox.ox.runtime.credentials.SecretAttempt.redact(text, event.values.toSet())
                ExecutionEffect.Invocation(invocation.copy(
                    args = kotlinx.serialization.json.Json.parseToJsonElement(redact(invocation.args.toString())),
                    outcome = when (val outcome = invocation.outcome) {
                        is Invocation.Outcome.Succeeded -> Invocation.Outcome.Succeeded(outcome.value?.let { kotlinx.serialization.json.Json.parseToJsonElement(redact(it.toString())) })
                        is Invocation.Outcome.Failed -> Invocation.Outcome.Failed(redact(outcome.message))
                        Invocation.Outcome.Running -> outcome
                    },
                ))
            })
            is ExecutionEvent.Finish -> execution.copy(
                effects = execution.effects.map { effect ->
                    if (effect is ExecutionEffect.Invocation && effect.invocation.isRunning) {
                        OxLog.info("conversationDocument.finishExecution.abandoned", "name" to effect.invocation.name)
                        ExecutionEffect.Invocation(effect.invocation.copy(outcome = Invocation.Outcome.Failed("Execution finished before the invocation completed")))
                    } else effect
                },
                outcome = if (event.isError) ExecutionOutcome.Failed(event.output) else ExecutionOutcome.Succeeded(event.output),
            )
        }
    }

    private fun mutateTurn(body: (AgentTurn) -> AgentTurn) {
        val last = turns.lastOrNull() as? Turn.Agent
        if (last == null || last.turn.outcome != TurnOutcome.Running) return reject("turn-mutation-invalid")
        turns = turns.dropLast(1) + last.copy(turn = body(last.turn))
    }

    private fun mutateExecution(id: StepID, body: (Execution) -> Execution) {
        val generation = openGeneration ?: return reject("execution-mutation-invalid")
        mutateTurn { turn ->
            val index = openExecutionIndex(turn, generation.id, id) ?: return@mutateTurn turn.also { reject("execution-mutation-invalid") }
            val execution = (turn.steps[index].kind as Step.Kind.Execute).execution
            turn.copy(steps = turn.steps.toMutableList().apply { set(index, this[index].copy(kind = Step.Kind.Execute(body(execution)))) })
        }
    }

    private fun reproject() {
        val projected = ConversationProjection.renderWithSource(turns, ordinalOffset = firstBlockOrdinal)
        projection = projected.map { it.first }
        sourceTurnIDs = projected.associate { (block, entry) -> RenderBlockID(block.id) to turns[entry].id }
    }

    private fun validateIDs() {
        val ids = mutableSetOf<String>()
        var count = 0
        for (turn in turns) {
            count += 1
            ids += turn.id.rawValue
            if (turn is Turn.Agent) turn.turn.steps.forEach { count += 1; ids += it.id.rawValue }
        }
        if (ids.size != count) OxLog.error("conversationDocument.duplicateId", "ids" to ids.size, "records" to count)
    }

    companion object {
        /** A restored document whose unfinished turns are sealed as cancelled, as iOS restoring. */
        fun restoring(turns: List<Turn>, before: Int? = null): ConversationDocument = ConversationDocument(turns).apply {
            apply(ConversationDocumentEvent.SealAllTurns)
            if (before != null) {
                firstBlockOrdinal = before - blockCount
                reproject()
            }
        }

        private fun reject(event: String) = OxLog.error("conversationDocument.reject", "event" to event)

        private fun files(block: Block): List<FileItem> = when (val kind = block.kind) {
            is Block.Kind.UserText -> kind.attachments
            is Block.Kind.UserSkill -> kind.attachments
            is Block.Kind.AgentContent -> kind.items.mapNotNull { (it as? ContentItem.Artifact)?.file }
            else -> emptyList()
        }

        private fun openExecutionIndex(turn: AgentTurn, generation: AgentGenerationID, id: StepID? = null): Int? = turn.steps.indexOfLast { step ->
            step.generation == generation && (id == null || step.id == id) &&
                (step.kind as? Step.Kind.Execute)?.execution?.outcome == ExecutionOutcome.Running
        }.takeIf { it >= 0 }

        private fun replacedEffectIndex(effect: ExecutionEffect, effects: List<ExecutionEffect>): Int? = when (effect) {
            is ExecutionEffect.Artifact -> effects.indexOfLast { it is ExecutionEffect.Artifact && it.file.fileName.equals(effect.file.fileName, ignoreCase = true) }
            is ExecutionEffect.Skill -> effects.indexOfLast { it is ExecutionEffect.Skill && it.skill["name"].string().equals(effect.skill["name"].string(), ignoreCase = true) }
            else -> -1
        }.takeIf { it >= 0 }

        private fun recoverInterruptedContent(turn: AgentTurn, generation: AgentGenerationID): AgentTurn {
            val reconciled = reconcileMaterializedContent(turn, generation)
            return reconciled.copy(steps = reconciled.steps.map { step ->
                if (step.generation != generation) return@map step
                when (val kind = step.kind) {
                    is Step.Kind.Execute -> step.copy(kind = Step.Kind.Execute(kind.execution.copy(
                        outcome = if (kind.execution.outcome == ExecutionOutcome.Running) ExecutionOutcome.Failed("Interrupted") else kind.execution.outcome,
                        effects = kind.execution.effects.map { effect ->
                            if (effect is ExecutionEffect.Invocation && effect.invocation.isRunning) ExecutionEffect.Invocation(effect.invocation.copy(outcome = Invocation.Outcome.Failed("Interrupted")))
                            else effect
                        },
                    )))
                    is Step.Kind.Confirm -> if (kind.prompt.outcome == PromptOutcome.Pending) step.copy(kind = Step.Kind.Confirm(kind.prompt.copy(outcome = STOPPED))) else step
                    is Step.Kind.Choice -> if (kind.prompt.outcome == PromptOutcome.Pending) step.copy(kind = Step.Kind.Choice(kind.prompt.copy(outcome = STOPPED))) else step
                    else -> step
                }
            })
        }

        private val STOPPED = PromptOutcome.Cancelled("The user stopped before answering.", "Stopped")

        private fun reconcileMaterializedContent(turns: List<Turn>): List<Turn> = turns.map { turn ->
            if (turn !is Turn.Agent) return@map turn
            turn.copy(turn = turn.turn.generations.fold(turn.turn) { agent, generation -> reconcileMaterializedContent(agent, generation.id) })
        }

        /**
         * Marks invocations whose embedded result (artifact, sign-in or payment control, widget) already appeared as
         * succeeded, and their execution too when nothing else remained, as iOS reconcileMaterializedContent.
         */
        private fun reconcileMaterializedContent(turn: AgentTurn, generation: AgentGenerationID): AgentTurn {
            val steps = turn.steps
            return turn.copy(steps = steps.mapIndexed { stepIndex, step ->
                if (step.generation != generation) return@mapIndexed step
                var execution = (step.kind as? Step.Kind.Execute)?.execution ?: return@mapIndexed step
                var completes = false
                execution = execution.copy(effects = execution.effects.mapIndexed { effectIndex, effect ->
                    val invocation = (effect as? ExecutionEffect.Invocation)?.invocation ?: return@mapIndexed effect
                    val materialized = materialization(invocation, effectIndex, stepIndex, generation, steps) ?: return@mapIndexed effect
                    completes = completes || materialized
                    val interrupted = invocation.isRunning || (invocation.outcome as? Invocation.Outcome.Failed)?.message == "Interrupted"
                    if (interrupted) ExecutionEffect.Invocation(invocation.copy(outcome = Invocation.Outcome.Succeeded(null))) else effect
                })
                val invocations = execution.effects.filterIsInstance<ExecutionEffect.Invocation>()
                val allSucceeded = invocations.isNotEmpty() && invocations.all { it.invocation.outcome is Invocation.Outcome.Succeeded }
                val interrupted = execution.outcome == ExecutionOutcome.Running || (execution.outcome as? ExecutionOutcome.Failed)?.output == "Interrupted"
                if (interrupted && completes && allSucceeded) execution = execution.copy(outcome = ExecutionOutcome.Succeeded("[]"))
                step.copy(kind = Step.Kind.Execute(execution))
            })
        }

        /** Null when not materialized; otherwise whether the materialization also completes the execution. */
        private fun materialization(invocation: Invocation, effectIndex: Int, stepIndex: Int, generation: AgentGenerationID, steps: List<Step>): Boolean? {
            if (invocation.name !in Actions.builtIn && invocation.name !in Actions.retired) return null
            val args = invocation.args as? JsonObject
            val filename = args?.get("filename").string()
            val domain = args?.get("domain").string()
            for (index in stepIndex until steps.size) {
                if (steps[index].generation != generation) continue
                val execution = (steps[index].kind as? Step.Kind.Execute)?.execution ?: continue
                for (effect in execution.effects.drop(if (index == stepIndex) effectIndex + 1 else 0)) {
                    when (effect) {
                        is ExecutionEffect.Artifact -> {
                            if (invocation.name != "ox.artifact.present" || filename == null || !effect.file.fileName.equals(filename, ignoreCase = true)) continue
                            return index != stepIndex && execution.source.isEmpty() && execution.outcome is ExecutionOutcome.Succeeded
                        }
                        is ExecutionEffect.ServiceControl -> {
                            domain ?: continue
                            val control = ServiceControl.decode(effect.value)?.takeIf { it.domain == domain } ?: continue
                            if ((invocation.name == Actions.serviceLogin && control is ServiceControl.Login) || (invocation.name == Actions.serviceSolve && control is ServiceControl.BotControl) ||
                                (invocation.name == Actions.servicePayment && control is ServiceControl.Payment)) return true
                        }
                        is ExecutionEffect.Shoveler -> if (invocation.name == Actions.widgetShoveler) return true
                        is ExecutionEffect.Video -> if (invocation.name == Actions.widgetVideo) return true
                        is ExecutionEffect.Image -> if (invocation.name == Actions.widgetImage) return true
                        is ExecutionEffect.Invocation -> return null
                        else -> Unit
                    }
                }
            }
            return null
        }
    }
}

package ai.openox.ox.runtime.durable

import ai.openox.ox.diagnostics.OxLog
import ai.openox.ox.runtime.agent.AssistantMessage
import ai.openox.ox.runtime.agent.ContentBlock
import ai.openox.ox.runtime.agent.Message
import ai.openox.ox.runtime.agent.StopReason
import ai.openox.ox.runtime.agent.ToolCall
import ai.openox.ox.runtime.agent.ToolResultMessage
import ai.openox.ox.runtime.agent.concatenatedText
import ai.openox.ox.runtime.agent.toolCalls
import ai.openox.ox.runtime.conversations.AgentGenerationID
import ai.openox.ox.runtime.conversations.AgentPrompt
import ai.openox.ox.runtime.conversations.AgentTurn
import ai.openox.ox.runtime.conversations.ConversationCodec
import ai.openox.ox.runtime.conversations.Execution
import ai.openox.ox.runtime.conversations.ExecutionEffect
import ai.openox.ox.runtime.conversations.ExecutionOutcome
import ai.openox.ox.runtime.conversations.Invocation
import ai.openox.ox.runtime.conversations.InvocationPreview
import ai.openox.ox.runtime.conversations.ModelGeneration
import ai.openox.ox.runtime.conversations.PromptOutcome
import ai.openox.ox.runtime.conversations.StableID
import ai.openox.ox.runtime.conversations.Step
import ai.openox.ox.runtime.conversations.StepID
import ai.openox.ox.runtime.conversations.Turn
import ai.openox.ox.runtime.conversations.TurnID
import ai.openox.ox.runtime.conversations.TurnOutcome
import ai.openox.ox.runtime.conversations.UserSkillInvocation
import ai.openox.ox.runtime.conversations.UserTurn
import ai.openox.ox.runtime.conversations.string
import kotlin.math.abs
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.put

/**
 * Builds turns from committed pi messages and the native turn annotations stored beside them, as iOS
 * DurableConversationProjection. Android also projects its live session: [running] keeps the last agent turn open,
 * [progress] places ox.user.progress notes recorded before a message index, and [skill] recognizes expanded skill
 * intents that have no annotation.
 */
object DurableConversationProjection {
    /** Stored ox.native.turn and ox.native.presentation annotations, newest kept per turn ID. */
    fun annotations(entries: List<JsonElement>): List<Turn> {
        val latest = mutableListOf<Turn>()
        val seen = mutableSetOf<String>()
        for (entry in entries.asReversed()) {
            val fields = entry as? JsonObject ?: continue
            if (fields["kind"].string() !in setOf("ox.native.turn", "ox.native.presentation")) continue
            val stored = (fields["data"] as? JsonObject)?.get("turn") as? JsonObject ?: continue
            val turn = runCatching { ConversationCodec.turn(restoringStepText(stored)) }.getOrElse {
                OxLog.warning("piDurable.annotation.ignored", "entry" to (fields["id"] as? JsonPrimitive)?.intOrNull, "message" to it.message)
                null
            } ?: continue
            if (seen.add(turn.id.rawValue)) latest += turn
        }
        return latest.asReversed()
    }

    /** Projects committed entries, as iOS turns(from:). */
    fun turns(entries: List<JsonElement>, namespace: String, reserved: Set<TurnID> = emptySet()): List<Turn> {
        val annotations = annotations(entries)
        val builder = Builder(annotations, reserved, null)
        val seen = mutableSetOf<Int>()
        for (entry in entries) {
            val fields = entry as? JsonObject ?: throw AgentRuntimeException("Invalid Pi presentation entry")
            val kind = fields["kind"].string().orEmpty()
            if (kind == "pi.reset" || kind == "pi.compaction") continue
            val models = (fields["model"] as? JsonArray).orEmpty()
            if (models.isEmpty()) continue
            val id = (fields["id"] as? JsonPrimitive)?.intOrNull
            if (id == null || !seen.add(id)) throw AgentRuntimeException("Pi presentation entry identity is missing or duplicated")
            val turnID = (((fields["data"] as? JsonObject)?.get("turn") as? JsonObject)?.get("id")).string()?.let(::TurnID)
            models.forEachIndexed { index, value ->
                if ((value as? JsonObject)?.get("role").string() == "system") return@forEachIndexed
                builder.append(DurableMessageCodec.decode(value, includeTransientReferences = false), "$namespace:$id:$index", turnID)
            }
        }
        builder.finishAgent(running = false)
        return builder.turns
    }

    /** Projects a live session's messages; [live] is the streaming or interrupted assistant message. */
    fun turns(
        messages: List<JsonObject>,
        live: JsonObject?,
        namespace: String,
        annotations: List<Turn>,
        running: Boolean,
        progress: Map<Int, List<String>> = emptyMap(),
        skill: (String) -> UserSkillInvocation? = { null },
    ): List<Turn> {
        val builder = Builder(annotations, emptySet(), skill)
        (messages + listOfNotNull(live)).forEachIndexed { index, value ->
            progress[index]?.forEach(builder::progress)
            val message = runCatching { DurableMessageCodec.decode(value, includeTransientReferences = false) }.getOrElse {
                OxLog.warning("piDurable.message.ignored", "index" to index, "message" to it.message)
                return@forEachIndexed
            }
            runCatching { builder.append(message, "$namespace:m$index", null) }.onFailure {
                OxLog.warning("piDurable.projection.skipped", "index" to index, "message" to it.message)
            }
        }
        progress[messages.size + (if (live != null) 1 else 0)]?.forEach(builder::progress)
        builder.finishAgent(running)
        return builder.turns
    }

    private class Decoration(val turnID: TurnID, val generation: ModelGeneration, val steps: List<Step>) {
        fun matchingSteps(call: ToolCall): List<Step> = steps.filter { step ->
            step.toolCall?.let { return@filter it == call }
            step.toolResult?.let { return@filter it.toolCallId == call.id && it.toolName == call.name }
            if (step.id.rawValue == call.id) return@filter true
            val execution = (step.kind as? Step.Kind.Execute)?.execution ?: return@filter false
            (call.arguments as? JsonObject)?.get("source").string() == execution.source
        }
    }

    private class Builder(val annotations: List<Turn>, reserved: Set<TurnID>, val skill: ((String) -> UserSkillInvocation?)?) {
        val decorations = annotations.filterIsInstance<Turn.Agent>().flatMap { turn ->
            turn.turn.generations.map { generation -> Decoration(turn.id, generation, turn.turn.steps.filter { it.generation == generation.id }) }
        }
        val usedTurnIDs = reserved.toMutableSet()
        val turns = mutableListOf<Turn>()
        var agent: AgentTurn? = null
        var agentID: TurnID? = null
        val toolDecorations = mutableMapOf<StepID, List<Step>>()

        fun append(message: Message, namespace: String, turnID: TurnID?) {
            when (message) {
                is Message.User -> {
                    finishAgent(running = false)
                    val user = message.message
                    val intent = user.content.concatenatedText
                    val attachments = user.content.filterIsInstance<ContentBlock.Attachment>().map { it.file }
                    val at = user.timestamp / 1000.0
                    val rich = annotations.filterIsInstance<Turn.User>().filter { candidate ->
                        (turnID == null || turnID == candidate.id) && candidate.turn.intent == intent &&
                            candidate.turn.attachments.map { it.fileName } == attachments.map { it.fileName }
                    }
                    val matched = rich.lastOrNull { abs(it.turn.at - at) < 0.001 } ?: rich.singleOrNull()
                    val invocation = matched?.turn?.skillInvocation?.takeIf { it.expandedIntent == intent } ?: skill?.invoke(intent)
                    val id = unused(turnID) ?: unused(matched?.id) ?: derivedTurnID("$namespace:user")
                    usedTurnIDs += id
                    turns += Turn.User(UserTurn(
                        intent, attachments, matched?.turn?.at ?: at, matched?.turn?.submissionID, invocation, matched?.turn?.scheduleName,
                    ), id)
                }
                is Message.Assistant -> appendAssistant(message.message, namespace, turnID)
                is Message.ToolResult -> appendResult(message.message)
                is Message.System -> Unit
            }
        }

        fun unused(id: TurnID?): TurnID? = id?.takeIf { it !in usedTurnIDs && it != agentID }

        fun derivedTurnID(namespace: String): TurnID {
            var id = TurnID(StableID.uuid(namespace))
            var collisions = 0
            while (unused(id) == null) {
                collisions += 1
                id = TurnID(StableID.uuid("$namespace:$collisions"))
            }
            if (collisions > 0) OxLog.warning("piDurable.projection.turnIdCollision", "collisions" to collisions)
            return id
        }

        fun appendAssistant(assistant: AssistantMessage, namespace: String, turnID: TurnID?) {
            val at = assistant.timestamp / 1000.0
            val calls = assistant.content.toolCalls
            val candidates = decorations.filter { decoration ->
                if (decoration.generation.model != assistant.model) return@filter false
                val recorded = decoration.generation.assistantMessage
                if (calls.isEmpty()) abs((recorded?.timestamp?.div(1000.0) ?: decoration.generation.at) - at) < 0.001 && recorded?.content == assistant.content
                else calls.all { call -> decoration.matchingSteps(call).isNotEmpty() || recorded?.content?.toolCalls?.contains(call) == true }
            }
            val rich = candidates.minByOrNull { abs((it.generation.assistantMessage?.timestamp?.div(1000.0) ?: it.generation.at) - at) }
            if (agent == null) {
                agent = AgentTurn(at, emptyList(), emptyList(), TurnOutcome.Running)
                agentID = unused(turnID) ?: unused(rich?.turnID) ?: derivedTurnID("$namespace:agent")
            }
            val generationID = AgentGenerationID(StableID.uuid("$namespace:generation"))
            val steps = mutableListOf<Step>()
            assistant.content.forEachIndexed { index, block ->
                val stepID = StepID(StableID.uuid("$namespace:block:$index"))
                steps += when (block) {
                    is ContentBlock.Text -> Step(stepID, generationID, Step.Kind.Text(block.value.text))
                    is ContentBlock.Thinking -> Step(stepID, generationID, Step.Kind.Reasoning(block.value.thinking))
                    is ContentBlock.Call -> {
                        val matching = candidates.flatMap { it.matchingSteps(block.call) }
                        toolDecorations[stepID] = matching
                        Step(stepID, generationID, action(block.call, matching.lastOrNull(), stepID), block.call)
                    }
                    is ContentBlock.Attachment -> Step(stepID, generationID, Step.Kind.Execute(Execution("", listOf(ExecutionEffect.Artifact(block.file)), ExecutionOutcome.Succeeded(""))))
                }
            }
            for (step in rich?.steps.orEmpty()) {
                if (step.toolCall != null || step.toolResult != null) continue
                val kind = when (val decorated = step.kind) {
                    is Step.Kind.Confirm -> Step.Kind.Confirm(sealed(decorated.prompt))
                    is Step.Kind.Choice -> Step.Kind.Choice(sealed(decorated.prompt))
                    is Step.Kind.Compaction -> decorated
                    else -> continue
                }
                steps += Step(StepID(StableID.uuid("$namespace:decoration:${step.id.rawValue}")), generationID, kind)
            }
            val current = agent!!
            agent = current.copy(
                generations = current.generations + ModelGeneration(generationID, at, assistant.model, outcome(assistant), assistant),
                steps = current.steps + steps,
            )
        }

        fun appendResult(result: ToolResultMessage) {
            val current = agent ?: throw AgentRuntimeException("Pi tool result has no matching canonical call")
            val index = current.steps.indexOfLast { it.toolCall?.id == result.toolCallId && it.toolResult == null }
            if (index < 0) throw AgentRuntimeException("Pi tool result has no matching canonical call")
            val step = current.steps[index]
            val call = step.toolCall
            if (call == null || call.name != result.toolName) throw AgentRuntimeException("Pi tool result does not match its canonical capability")
            val matching = toolDecorations.remove(step.id).orEmpty()
            val decoration = matching.lastOrNull { recorded ->
                val stored = recorded.toolResult ?: return@lastOrNull false
                stored.toolCallId == result.toolCallId && stored.toolName == result.toolName && stored.isError == result.isError && stored.content == result.content
            } ?: matching.lastOrNull { it.toolResult == null }
            val text = result.content.concatenatedText
            val kind = when (val action = action(call, decoration, step.id)) {
                is Step.Kind.Execute -> {
                    val invocationID = StableID.uuid(invocationNamespace(step))
                    val effects = action.execution.effects.map { effect ->
                        if (effect !is ExecutionEffect.Invocation || effect.invocation.id != invocationID) effect
                        else ExecutionEffect.Invocation(effect.invocation.copy(
                            outcome = if (result.isError) Invocation.Outcome.Failed(failure(text)) else Invocation.Outcome.Succeeded(result.structuredContent),
                        ))
                    }.toMutableList()
                    result.content.filterIsInstance<ContentBlock.Attachment>().forEach { attachment ->
                        if (ExecutionEffect.Artifact(attachment.file) !in effects) effects += ExecutionEffect.Artifact(attachment.file)
                    }
                    result.activatedSkills.forEach { activated ->
                        if (effects.none { it is ExecutionEffect.Skill && it.skill["name"].string() == activated.name }) {
                            effects += ExecutionEffect.Skill(buildJsonObject {
                                put("name", activated.name)
                                put("description", "")
                                put("instructions", activated.content)
                            })
                        }
                    }
                    Step.Kind.Execute(action.execution.copy(
                        effects = effects,
                        outcome = if (result.isError) ExecutionOutcome.Failed(text) else ExecutionOutcome.Succeeded(text),
                    ))
                }
                is Step.Kind.Confirm -> Step.Kind.Confirm(action.prompt.copy(outcome = promptOutcome(result, action.prompt)))
                is Step.Kind.Choice -> Step.Kind.Choice(action.prompt.copy(outcome = promptOutcome(result, action.prompt)))
                else -> action
            }
            agent = current.copy(steps = current.steps.toMutableList().apply { set(index, step.copy(kind = kind, toolResult = result)) })
        }

        /** Adds an ox.user.progress note to the open execution, as iOS embeds .progress in the running Execution. */
        fun progress(message: String) {
            val current = agent ?: return
            val index = current.steps.indexOfLast { it.kind is Step.Kind.Execute }
            if (index < 0) return
            val execution = (current.steps[index].kind as Step.Kind.Execute).execution
            agent = current.copy(steps = current.steps.toMutableList().apply {
                set(index, current.steps[index].copy(kind = Step.Kind.Execute(execution.copy(effects = execution.effects + ExecutionEffect.Progress(message)))))
            })
        }

        fun finishAgent(running: Boolean) {
            var current = agent ?: return
            val id = agentID ?: return
            if (running) {
                current = current.copy(
                    generations = current.generations.mapIndexed { index, generation ->
                        if (index == current.generations.lastIndex) generation.copy(outcome = TurnOutcome.Running) else generation
                    },
                    steps = current.steps.map { step ->
                        val execution = (step.kind as? Step.Kind.Execute)?.execution
                        if (step.toolCall == null || step.toolResult != null || execution == null) step
                        else step.copy(kind = Step.Kind.Execute(execution.copy(
                            outcome = ExecutionOutcome.Running,
                            effects = execution.effects.map { effect ->
                                if (effect is ExecutionEffect.Invocation && effect.invocation.isFailed && (effect.invocation.outcome as Invocation.Outcome.Failed).message == "Interrupted") {
                                    ExecutionEffect.Invocation(effect.invocation.copy(outcome = Invocation.Outcome.Running))
                                } else effect
                            },
                        )))
                    },
                    outcome = TurnOutcome.Running,
                )
            } else {
                val generations = current.generations.map { generation ->
                    if (current.steps.any { it.generation == generation.id && it.toolCall != null && it.toolResult == null }) generation.copy(outcome = TurnOutcome.Cancelled(generation.at))
                    else generation
                }
                val last = generations.lastOrNull()
                val outcome = when {
                    last == null -> TurnOutcome.Cancelled(current.at)
                    last.assistantMessage?.stopReason == StopReason.ToolUse -> TurnOutcome.Cancelled(last.at)
                    else -> last.outcome
                }
                current = current.copy(generations = generations, outcome = outcome)
                (annotations.lastOrNull { it.id == id } as? Turn.Agent)?.turn?.let { annotated ->
                    for (generation in annotated.generations) {
                        if (generation.assistantMessage != null || current.generations.any { it.id == generation.id }) continue
                        val standalone = annotated.steps.filter { step ->
                            step.generation == generation.id && step.toolCall == null && step.toolResult == null &&
                                (step.kind as? Step.Kind.Execute)?.execution?.source?.isEmpty() == true
                        }
                        if (standalone.isEmpty()) continue
                        current = current.copy(generations = current.generations + generation, steps = current.steps + standalone)
                    }
                }
            }
            usedTurnIDs += id
            turns += Turn.Agent(current, id)
            agent = null
            agentID = null
            toolDecorations.clear()
        }
    }

    private fun action(call: ToolCall, decoration: Step?, id: StepID): Step.Kind {
        val arguments = call.arguments as? JsonObject
        return when (val kind = decoration?.kind) {
            is Step.Kind.Confirm -> Step.Kind.Confirm(sealed(kind.prompt))
            is Step.Kind.Choice -> Step.Kind.Choice(sealed(kind.prompt))
            is Step.Kind.Execute -> Step.Kind.Execute(Execution(
                arguments?.get("source").string().orEmpty(), sealed(kind.execution.effects), ExecutionOutcome.Failed("Interrupted"), kind.execution.invocationTrace,
            ))
            else -> {
                val invocation = Invocation(
                    StableID.uuid("pi:invocation:${id.rawValue}"), call.name, arguments?.get("purpose").string() ?: call.name, call.arguments,
                    Invocation.Outcome.Failed("Interrupted"),
                )
                Step.Kind.Execute(Execution(arguments?.get("source").string().orEmpty(), listOf(ExecutionEffect.Invocation(invocation)), ExecutionOutcome.Failed("Interrupted")))
            }
        }
    }

    private fun outcome(assistant: AssistantMessage): TurnOutcome {
        val at = assistant.timestamp / 1000.0
        assistant.errorMessage?.let { return if (it == "aborted") TurnOutcome.Cancelled(at) else TurnOutcome.Failed(at, it) }
        return when (assistant.stopReason) {
            StopReason.Stop, StopReason.ToolUse -> TurnOutcome.Completed(at)
            StopReason.Pending, StopReason.Aborted -> TurnOutcome.Cancelled(at)
            StopReason.Error -> TurnOutcome.Failed(at, "Model generation failed")
            StopReason.Length -> TurnOutcome.Failed(at, "Model output token limit reached")
        }
    }

    private fun promptOutcome(result: ToolResultMessage, decoration: AgentPrompt): PromptOutcome {
        val answer = result.content.concatenatedText
        val resolution = if (decoration.answer == answer) decoration.resolution else null
        return if (result.isError) PromptOutcome.Cancelled(answer, resolution) else PromptOutcome.Answered(answer, resolution)
    }

    private fun sealed(prompt: AgentPrompt): AgentPrompt =
        if (prompt.outcome == PromptOutcome.Pending) prompt.copy(outcome = PromptOutcome.Cancelled("Interrupted", "Stopped")) else prompt

    private fun sealed(effects: List<ExecutionEffect>): List<ExecutionEffect> = effects.map { effect ->
        if (effect is ExecutionEffect.Invocation && effect.invocation.isRunning) ExecutionEffect.Invocation(effect.invocation.copy(outcome = Invocation.Outcome.Failed("Interrupted")))
        else effect
    }

    private fun invocationNamespace(step: Step) = "pi:invocation:${step.id.rawValue}"

    /** The failing line of a tool result, without the "[error] " marker, as Android has shown failed calls. */
    private fun failure(text: String): String =
        text.lineSequence().lastOrNull { it.isNotBlank() }.orEmpty().removePrefix("[error] ").take(ai.openox.ox.runtime.LocalHost.FAILURE_LENGTH)

    /** Restores step text that iOS stores as an index into its generation's assistant text, as iOS restoringStepText. */
    private fun restoringStepText(turn: JsonObject): JsonObject {
        val agent = turn["agent"] as? JsonObject ?: return turn
        val steps = agent["steps"] as? JsonArray ?: return turn
        val generations = agent["generations"] as? JsonArray ?: return turn
        val texts = generations.mapNotNull { generation ->
            val fields = generation as? JsonObject ?: return@mapNotNull null
            val content = ((fields["assistantMessage"] as? JsonObject)?.get("content") as? JsonArray) ?: return@mapNotNull null
            fields["id"].string()?.let { id ->
                id to content.mapNotNull { block -> ((block as? JsonObject)?.takeIf { it["type"].string() == "text" }?.get("text") as? JsonObject)?.get("text").string() }
            }
        }.toMap()
        var restored = false
        val restoredSteps = steps.map { step ->
            val value = step as? JsonObject ?: return@map step
            val index = (value["generationTextIndex"] as? JsonPrimitive)?.intOrNull ?: return@map step
            val candidates = texts[value["generation"].string()] ?: return@map step
            val text = candidates.getOrNull(index) ?: return@map step
            restored = true
            JsonObject(value - "generationTextIndex" + ("text" to JsonPrimitive(text)))
        }
        if (!restored) return turn
        return JsonObject(turn + ("agent" to JsonObject(agent + ("steps" to JsonArray(restoredSteps)))))
    }
}

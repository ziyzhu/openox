package ai.openox.ox.runtime.conversations

import ai.openox.ox.runtime.agent.AssistantMessage
import ai.openox.ox.runtime.agent.ContentBlock
import ai.openox.ox.runtime.agent.Message
import ai.openox.ox.runtime.agent.StopReason
import ai.openox.ox.runtime.agent.TextContent
import ai.openox.ox.runtime.agent.ThinkingContent
import ai.openox.ox.runtime.agent.ToolCall
import ai.openox.ox.runtime.agent.ToolResultMessage
import ai.openox.ox.runtime.files.FileItem
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

/** Renders turns into transcript blocks and model wire messages, as iOS ConversationProjection. */
object ConversationProjection {
    private sealed interface EmbedKey {
        data class File(val name: String) : EmbedKey
        data class ServiceInspector(val domain: String) : EmbedKey
        data class Skill(val name: String) : EmbedKey
    }

    fun render(turns: List<Turn>): List<Block> = renderWithSource(turns).map { it.first }

    fun wire(turns: List<Turn>): List<Message> {
        val out = mutableListOf<Message>()
        for (turn in turns) {
            when (turn) {
                is Turn.User -> out += Message.User(ai.openox.ox.runtime.agent.UserMessage(
                    listOf(ContentBlock.Text(TextContent(turn.turn.intent))) + turn.turn.attachments.map { ContentBlock.Attachment(it) },
                    (turn.turn.at * 1000).toLong(),
                ))
                is Turn.Agent -> for (generation in turn.turn.generations) {
                    val content = mutableListOf<ContentBlock>()
                    val results = mutableListOf<Message>()
                    val at = (generation.at * 1000).toLong()
                    for (step in turn.turn.steps.filter { it.generation == generation.id }) {
                        when (val kind = step.kind) {
                            is Step.Kind.Reasoning -> content += ContentBlock.Thinking(ThinkingContent(kind.text))
                            is Step.Kind.Text -> content += ContentBlock.Text(TextContent(kind.text))
                            is Step.Kind.Execute, is Step.Kind.Confirm, is Step.Kind.Choice -> {
                                if (kind !is Step.Kind.Execute && step.toolCall == null && generation.assistantMessage != null) continue
                                val callId = step.toolCall?.id ?: step.toolResult?.toolCallId ?: step.id.rawValue
                                val (derived, result) = wireAction(step, callId, at)
                                content += ContentBlock.Call(step.toolCall ?: derived)
                                results += Message.ToolResult(step.toolResult ?: result)
                            }
                            is Step.Kind.Compaction -> Unit
                            Step.Kind.Wire -> {
                                (step.toolCall ?: step.toolResult?.let { ToolCall(it.toolCallId, it.toolName, JsonObject(emptyMap()), providerCallID = it.providerCallID) })
                                    ?.let { content += ContentBlock.Call(it) }
                                step.toolResult?.let { results += Message.ToolResult(it) }
                            }
                        }
                    }
                    val recorded = generation.assistantMessage
                    val assistant = if (recorded == null) {
                        AssistantMessage(generation.model, content, stopReason = StopReason.Stop, timestamp = at, errorMessage = generation.outcome.error)
                    } else {
                        val existing = recorded.content.filterIsInstance<ContentBlock.Call>().map { it.call.id }.toSet()
                        recorded.copy(content = recorded.content + content.filter { it is ContentBlock.Call && it.call.id !in existing })
                    }
                    out += Message.Assistant(assistant)
                    out += results
                }
            }
        }
        return out
    }

    private fun wireAction(step: Step, callId: String, at: Long): Pair<ToolCall, ToolResultMessage> {
        fun result(name: String, text: String, files: List<FileItem> = emptyList(), isError: Boolean) =
            ToolResultMessage(callId, name, listOf(ContentBlock.Text(TextContent(text))) + files.map { ContentBlock.Attachment(it) }, isError, at)
        return when (val kind = step.kind) {
            is Step.Kind.Execute -> {
                val call = ToolCall(callId, "execute", buildJsonObject { put("source", kind.execution.source) })
                val files = mutableListOf<FileItem>()
                kind.execution.effects.forEach { effect ->
                    val file = (effect as? ExecutionEffect.Artifact)?.file ?: (effect as? ExecutionEffect.Media)?.file ?: return@forEach
                    if (files.none { it.fileName.equals(file.fileName, ignoreCase = true) }) files += file
                }
                call to result("execute", kind.execution.output, files, kind.execution.isError)
            }
            is Step.Kind.Confirm -> ToolCall(callId, "ask_user_confirmation", buildJsonObject { put("body", kind.prompt.prompt) }) to
                result("ask_user_confirmation", kind.prompt.answer.orEmpty(), isError = false)
            is Step.Kind.Choice -> ToolCall(callId, "ask_user_choice", buildJsonObject {
                put("body", kind.prompt.prompt)
                put("options", JsonArray(kind.prompt.options.map(::JsonPrimitive)))
            }) to result("ask_user_choice", kind.prompt.answer.orEmpty(), isError = false)
            else -> error("Only actions have wire calls")
        }
    }

    /** Blocks with the index of the turn each came from; block IDs are StableID ordinals as on iOS. */
    fun renderWithSource(turns: List<Turn>, turnOffset: Int = 0, ordinalOffset: Int = 0): List<Pair<Block, Int>> {
        val out = mutableListOf<Pair<Block, Int>>()
        var trace = mutableListOf<TraceEntry>()
        var omittedInvocations = 0
        var bubble = mutableListOf<ContentItem>()
        var groupStart = 0.0
        var groupEntry = 0
        var groupSealedAt: Double? = null
        var ordinal = ordinalOffset

        fun slot(): String = StableID.uuid("$ordinal").also { ordinal += 1 }
        fun promptSlot(id: StepID): String = id.rawValue.also { ordinal += 1 }
        fun openGroup(at: Double, entry: Int) {
            if (trace.isNotEmpty() || bubble.isNotEmpty()) return
            groupStart = at
            groupEntry = entry
            groupSealedAt = null
        }
        fun flushTrace() {
            if (trace.isEmpty() && omittedInvocations == 0) return
            var previous = out.size - 1
            while (previous >= 0 && out[previous].second == groupEntry) {
                val items = (out[previous].first.kind as? Block.Kind.AgentContent)?.items ?: break
                if (items.isEmpty() || !items.all { item ->
                        when (item) {
                            is ContentItem.Text -> item.text.isBlank()
                            is ContentItem.Progress -> false
                            else -> true
                        }
                    }) break
                previous -= 1
            }
            val existing = out.getOrNull(previous)
            val existingTrace = (existing?.first?.kind as? Block.Kind.Thinking)?.trace
            if (previous >= 0 && previous < out.size - 1 && existing?.second == groupEntry && existingTrace != null) {
                val omitted = (existingTrace.omittedInvocations ?: 0) + omittedInvocations
                out[previous] = existing.first.copy(kind = Block.Kind.Thinking(ThinkingTrace(
                    existingTrace.entries + trace, groupSealedAt, omitted.takeIf { it > 0 },
                ))) to existing.second
            } else {
                out += Block(slot(), groupStart, Block.Kind.Thinking(ThinkingTrace(trace.toList(), groupSealedAt, omittedInvocations.takeIf { it > 0 }))) to groupEntry
            }
            trace = mutableListOf()
            omittedInvocations = 0
        }
        fun flushBubble() {
            if (bubble.isEmpty()) return
            out += Block(slot(), groupStart, Block.Kind.AgentContent(bubble.toList())) to groupEntry
            bubble = mutableListOf()
        }

        turns.forEachIndexed { offset, value ->
            val entry = turnOffset + offset
            when (value) {
                is Turn.User -> {
                    flushTrace()
                    flushBubble()
                    val turn = value.turn
                    val kind = turn.skillInvocation?.let { Block.Kind.UserSkill(it, turn.attachments) } ?: Block.Kind.UserText(turn.intent, turn.attachments)
                    out += Block(slot(), turn.at, kind, turn.scheduleName) to entry
                }
                is Turn.Agent -> {
                    val turn = value.turn
                    val remaining = embedCounts(turn)
                    val answers = turn.steps.mapNotNull { (it.kind as? Step.Kind.Text)?.text?.trim() }.toSet()
                    val generations = turn.generations.associateBy { it.id }
                    for (step in turn.steps) {
                        val generation = generations[step.generation]
                        val createdAt = generation?.at ?: turn.at
                        when (val kind = step.kind) {
                            is Step.Kind.Reasoning -> {
                                if (kind.text.trim() in answers) continue
                                flushBubble()
                                openGroup(createdAt, entry)
                                Reasoning.paragraphs(kind.text).forEachIndexed { index, section ->
                                    trace += TraceEntry.Thought(Reasoning(StableID.uuid("${step.id.rawValue}.r$index"), section))
                                }
                                groupSealedAt = generation?.completedAt
                            }
                            is Step.Kind.Text -> {
                                flushTrace()
                                openGroup(createdAt, entry)
                                bubble += ContentItem.Text(kind.text)
                            }
                            is Step.Kind.Execute -> {
                                for (effect in kind.execution.effects) {
                                    fun embed(item: ContentItem) {
                                        flushTrace()
                                        openGroup(createdAt, entry)
                                        bubble += item
                                    }
                                    when (effect) {
                                        is ExecutionEffect.Invocation -> {
                                            flushBubble()
                                            openGroup(createdAt, entry)
                                            trace += TraceEntry.Call(effect.invocation)
                                            groupSealedAt = generation?.completedAt
                                        }
                                        is ExecutionEffect.Progress -> {
                                            flushTrace()
                                            flushBubble()
                                            openGroup(createdAt, entry)
                                            bubble += ContentItem.Progress(effect.message)
                                            flushBubble()
                                        }
                                        is ExecutionEffect.ServiceControl -> embed(ContentItem.ServiceControl(effect.value))
                                        is ExecutionEffect.ServiceInspector -> {
                                            val domain = effect.value["domain"].string().orEmpty().lowercase()
                                            if (consume(EmbedKey.ServiceInspector(domain), remaining)) embed(ContentItem.ServiceInspector(effect.value))
                                        }
                                        is ExecutionEffect.Shoveler -> embed(ContentItem.Shoveler(effect.value))
                                        is ExecutionEffect.Video -> embed(ContentItem.Video(effect.value))
                                        is ExecutionEffect.Image -> embed(ContentItem.Image(effect.value))
                                        is ExecutionEffect.Artifact -> if (consume(EmbedKey.File(effect.file.fileName.lowercase()), remaining)) embed(ContentItem.Artifact(effect.file))
                                        is ExecutionEffect.Skill -> {
                                            val name = effect.skill["name"].string().orEmpty().lowercase()
                                            if (consume(EmbedKey.Skill(name), remaining)) embed(ContentItem.Skill(effect.skill))
                                        }
                                        is ExecutionEffect.Media -> Unit
                                    }
                                }
                                kind.execution.invocationTrace?.omittedCalls?.takeIf { it > 0 }?.let { omitted ->
                                    flushBubble()
                                    openGroup(createdAt, entry)
                                    omittedInvocations += omitted
                                }
                            }
                            is Step.Kind.Confirm -> {
                                flushTrace()
                                flushBubble()
                                val promptKind = if (step.toolCall?.name == "ask_user_confirmation") ConversationPromptKind.Choice else ConversationPromptKind.Permission
                                out += Block(promptSlot(step.id), createdAt, Block.Kind.Prompt(promptKind, kind.prompt.prompt, kind.prompt.options, kind.prompt.answer, kind.prompt.resolution, kind.prompt.permission)) to entry
                            }
                            is Step.Kind.Choice -> {
                                flushTrace()
                                flushBubble()
                                out += Block(promptSlot(step.id), createdAt, Block.Kind.Prompt(ConversationPromptKind.Choice, kind.prompt.prompt, kind.prompt.options, kind.prompt.answer, kind.prompt.resolution, null)) to entry
                            }
                            is Step.Kind.Compaction -> {
                                flushTrace()
                                flushBubble()
                                out += Block(slot(), kind.value.at, Block.Kind.Compaction(kind.value)) to entry
                            }
                            Step.Kind.Wire -> Unit
                        }
                    }
                }
            }
        }
        flushTrace()
        flushBubble()
        return out
    }

    private fun embedCounts(turn: AgentTurn): MutableMap<EmbedKey, Int> {
        val counts = mutableMapOf<EmbedKey, Int>()
        for (step in turn.steps) {
            val execution = (step.kind as? Step.Kind.Execute)?.execution ?: continue
            for (effect in execution.effects) {
                val key = when (effect) {
                    is ExecutionEffect.Artifact -> EmbedKey.File(effect.file.fileName.lowercase())
                    is ExecutionEffect.ServiceInspector -> EmbedKey.ServiceInspector(effect.value["domain"].string().orEmpty().lowercase())
                    is ExecutionEffect.Skill -> EmbedKey.Skill(effect.skill["name"].string().orEmpty().lowercase())
                    else -> null
                } ?: continue
                counts[key] = (counts[key] ?: 0) + 1
            }
        }
        return counts
    }

    /** True for the last occurrence of a repeated embed, so each file, inspector or skill appears once. */
    private fun consume(key: EmbedKey, counts: MutableMap<EmbedKey, Int>): Boolean {
        val count = counts[key]
        if (count == null || count <= 1) {
            counts.remove(key)
            return true
        }
        counts[key] = count - 1
        return false
    }
}

package ai.openox.ox.runtime.conversations

import ai.openox.ox.runtime.files.FileItem
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.addJsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonArray
import kotlinx.serialization.json.putJsonObject

/** One rendered transcript block, as iOS Block. [createdAt] is seconds since 1970; JSON uses the Swift reference date. */
data class Block(val id: String, val createdAt: Double, val kind: Kind, val scheduleName: String? = null) {
    sealed interface Kind {
        data class UserText(val text: String, val attachments: List<FileItem> = emptyList()) : Kind
        data class UserSkill(val invocation: UserSkillInvocation, val attachments: List<FileItem> = emptyList()) : Kind
        data class AgentContent(val items: List<ContentItem>) : Kind
        data class Prompt(
            val promptKind: ConversationPromptKind,
            val prompt: String,
            val options: List<String>,
            val answer: String?,
            val resolution: String?,
            val permission: JsonObject?,
        ) : Kind
        data class Thinking(val trace: ThinkingTrace) : Kind
        data class Compaction(val value: ContextCompaction) : Kind
    }

    val isUserInitiated: Boolean get() = kind is Kind.UserText || kind is Kind.UserSkill

    fun json(): JsonObject = buildJsonObject {
        put("id", id)
        put("createdAt", ConversationDates.encode(createdAt))
        scheduleName?.let { put("scheduleName", it) }
        putJsonObject("kind") {
            when (kind) {
                is Kind.UserText -> {
                    put("type", "userText")
                    put("text", kind.text)
                    putJsonArray("attachments") { kind.attachments.forEach { add(it.json()) } }
                }
                is Kind.UserSkill -> {
                    put("type", "userSkill")
                    putJsonObject("skillInvocation") {
                        put("skill", kind.invocation.skill)
                        put("argument", kind.invocation.argument)
                    }
                    putJsonArray("attachments") { kind.attachments.forEach { add(it.json()) } }
                }
                is Kind.AgentContent -> {
                    put("type", "agentContent")
                    putJsonArray("items") { kind.items.forEach { add(it.json()) } }
                }
                is Kind.Prompt -> {
                    put("type", "confirm")
                    put("promptKind", kind.promptKind.raw)
                    put("prompt", kind.prompt)
                    putJsonArray("options") { kind.options.forEach { add(kotlinx.serialization.json.JsonPrimitive(it)) } }
                    kind.answer?.let { put("answer", it) }
                    kind.resolution?.let { put("resolution", it) }
                    kind.permission?.let { put("permission", it) }
                }
                is Kind.Thinking -> {
                    put("type", "thinking")
                    put("trace", kind.trace.json())
                }
                is Kind.Compaction -> {
                    put("type", "contextCompaction")
                    putJsonObject("contextCompaction") {
                        put("at", ConversationDates.encode(kind.value.at))
                        put("tokensBefore", kind.value.tokensBefore)
                    }
                }
            }
        }
    }
}

enum class ConversationPromptKind(val raw: String) { Permission("permission"), Choice("choice") }

/** One item of an agent bubble, as iOS ContentItem; widget payloads keep their iOS JSON. */
sealed interface ContentItem {
    data class Text(val text: String) : ContentItem
    data class Progress(val message: String) : ContentItem
    data class ServiceControl(val value: JsonObject) : ContentItem
    data class ServiceInspector(val value: JsonObject) : ContentItem
    data class Shoveler(val value: JsonObject) : ContentItem
    data class Video(val value: JsonObject) : ContentItem
    data class Image(val value: JsonObject) : ContentItem
    data class Artifact(val file: FileItem) : ContentItem
    data class Skill(val skill: JsonObject) : ContentItem

    fun json(): JsonObject = buildJsonObject {
        when (this@ContentItem) {
            is Text -> put("text", text)
            is Progress -> put("progress", message)
            is ServiceControl -> put("serviceControl", value)
            is ServiceInspector -> put("serviceInspector", value)
            is Shoveler -> put("shoveler", value)
            is Video -> put("video", value)
            is Image -> put("image", value)
            is Artifact -> put("artifact", file.json())
            is Skill -> put("skill", skill)
        }
    }
}

data class ThinkingTrace(val entries: List<TraceEntry>, val completedAt: Double?, val omittedInvocations: Int? = null) {
    val invocations: List<Invocation> get() = entries.filterIsInstance<TraceEntry.Call>().map { it.invocation }
    val isEmpty: Boolean get() = entries.isEmpty() && (omittedInvocations ?: 0) == 0

    fun json(): JsonObject = buildJsonObject {
        putJsonArray("entries") {
            entries.forEach { entry ->
                addJsonObject {
                    when (entry) {
                        is TraceEntry.Thought -> {
                            put("kind", "reasoning")
                            putJsonObject("reasoning") {
                                put("id", entry.reasoning.id)
                                put("text", entry.reasoning.text)
                            }
                        }
                        is TraceEntry.Call -> {
                            put("kind", "invocation")
                            put("invocation", entry.invocation.json())
                        }
                    }
                }
            }
        }
        completedAt?.let { put("completedAt", ConversationDates.encode(it)) }
        omittedInvocations?.let { put("omittedInvocations", it) }
    }
}

data class Reasoning(val id: String = newID(), val text: String) {
    companion object {
        /** Splits reasoning into plain paragraphs, as iOS Reasoning.paragraphs (markdown emphasis and comments removed). */
        fun paragraphs(text: String): List<String> =
            text.split("\n").fold(mutableListOf(mutableListOf<String>())) { groups, line ->
                if (line.isBlank()) groups.add(mutableListOf()) else groups.last().add(line)
                groups
            }.filter { it.isNotEmpty() }.map { plain(it.joinToString(" ")) }.filter { it.isNotEmpty() }

        private fun plain(source: String): String = source
            .replace(Regex("(?s)<!--.*?-->"), "")
            .replace(Regex("\\*\\*(.+?)\\*\\*|__(.+?)__")) { it.groupValues[1].ifEmpty { it.groupValues[2] } }
            .replace(Regex("(?<![*\\w])\\*(?!\\s)(.+?)(?<!\\s)\\*(?!\\*)")) { it.groupValues[1] }
            .replace(Regex("`([^`]+)`")) { it.groupValues[1] }
            .replace(Regex("\\[([^\\]]+)]\\([^)]+\\)")) { it.groupValues[1] }
            .trim()
    }
}

sealed interface TraceEntry {
    val id: String

    data class Thought(val reasoning: Reasoning) : TraceEntry {
        override val id: String get() = reasoning.id
    }

    data class Call(val invocation: Invocation) : TraceEntry {
        override val id: String get() = invocation.id
    }
}

/** One ox.* call shown in a thinking trace, as iOS Invocation. */
data class Invocation(
    val id: String = newID(),
    val name: String,
    val purpose: String,
    val args: JsonElement,
    val outcome: Outcome = Outcome.Running,
    val preview: Preview? = null,
    val sources: JsonObject? = null,
) {
    data class Preview(val argumentsTruncated: Boolean, val resultTruncated: Boolean, val purposeTruncated: Boolean)

    sealed interface Outcome {
        data object Running : Outcome
        data class Succeeded(val value: JsonElement?) : Outcome
        data class Failed(val message: String) : Outcome
    }

    val isFailed: Boolean get() = outcome is Outcome.Failed
    val isRunning: Boolean get() = outcome is Outcome.Running

    /** iOS synthesized Codable: outcome is {"running":{}}, {"succeeded":{"_0":value}} or {"failed":{"_0":message}}. */
    fun json(): JsonObject = buildJsonObject {
        put("id", id)
        put("name", name)
        put("purpose", purpose)
        put("args", args)
        putJsonObject("outcome") {
            when (outcome) {
                Outcome.Running -> putJsonObject("running") {}
                is Outcome.Succeeded -> putJsonObject("succeeded") { outcome.value?.let { put("_0", it) } }
                is Outcome.Failed -> putJsonObject("failed") { put("_0", outcome.message) }
            }
        }
        preview?.let {
            putJsonObject("preview") {
                put("argumentsTruncated", it.argumentsTruncated)
                put("resultTruncated", it.resultTruncated)
                put("purposeTruncated", it.purposeTruncated)
            }
        }
        sources?.let { put("sources", it) }
    }
}

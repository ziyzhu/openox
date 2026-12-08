package ai.openox.ox.runtime.agent

import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull

/**
 * Message, content block and stop-reason vocabulary, as iOS AgentMessages. Android passes pi-ai messages as JSON;
 * these names and readers keep its code on the same terms as the Swift types.
 */
object AgentMessages {
    enum class Role(val raw: String) { System("system"), User("user"), Assistant("assistant"), ToolResult("toolResult") }

    enum class StopReason(val raw: String) { Pending("pending"), Stop("stop"), Length("length"), ToolUse("toolUse"), Error("error"), Aborted("aborted") }

    enum class ContentType(val raw: String) { Text("text"), Thinking("thinking"), ToolCall("toolCall"), Image("image") }

    fun role(message: JsonObject): Role? = Role.entries.firstOrNull { it.raw == message.text("role") }

    fun stopReason(message: JsonObject): StopReason? = StopReason.entries.firstOrNull { it.raw == message.text("stopReason") }

    fun blocks(message: JsonObject, type: ContentType): List<JsonObject> =
        (message["content"] as? JsonArray).orEmpty().filterIsInstance<JsonObject>().filter { it.text("type") == type.raw }

    /** The message's text blocks joined, as iOS concatenatedText. */
    fun concatenatedText(message: JsonObject): String = blocks(message, ContentType.Text).mapNotNull { it.text("text") }.joinToString("")

    fun toolCalls(message: JsonObject): List<JsonObject> = blocks(message, ContentType.ToolCall)

    private fun JsonObject.text(key: String) = (this[key] as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull
}

/** A text block, as iOS TextContent. */
data class TextContent(val text: String, val textSignature: String? = null, val thoughtSignature: String? = null)

/** A reasoning block, as iOS ThinkingContent. */
data class ThinkingContent(val thinking: String, val thinkingSignature: String? = null, val thoughtSignature: String? = null)

/** A model tool call, as iOS ToolCall. */
data class ToolCall(
    val id: String,
    val name: String,
    val arguments: kotlinx.serialization.json.JsonElement,
    val thoughtSignature: String? = null,
    val providerItemID: String? = null,
    val providerCallID: String? = null,
)

/** One message content block, as iOS ContentBlock. */
sealed interface ContentBlock {
    data class Text(val value: TextContent) : ContentBlock
    data class Attachment(val file: ai.openox.ox.runtime.files.FileItem) : ContentBlock
    data class Thinking(val value: ThinkingContent) : ContentBlock
    data class Call(val call: ToolCall) : ContentBlock
}

/** The text blocks of [this] joined, as iOS concatenatedText. */
val List<ContentBlock>.concatenatedText: String get() = filterIsInstance<ContentBlock.Text>().joinToString("") { it.value.text }

val List<ContentBlock>.toolCalls: List<ToolCall> get() = filterIsInstance<ContentBlock.Call>().map { it.call }

/** Token usage, as iOS Usage. */
data class Usage(
    val input: Int = 0,
    val output: Int = 0,
    val cachedInput: Int = 0,
    val cacheWriteInput: Int? = null,
    val totalTokens: Int = 0,
    val cost: UsageCost? = null,
)

/** A generation's cost, as iOS UsageCost: billed by the provider or estimated from list prices. */
data class UsageCost(val total: Double, val source: Source) {
    enum class Source(val raw: String) { Billed("billed"), Estimated("estimated") }
}

/** Assistant stop reasons, as iOS StopReason. */
enum class StopReason(val raw: String) { Pending("pending"), Stop("stop"), Length("length"), ToolUse("toolUse"), Error("error"), Aborted("aborted") }

/** Timestamps are milliseconds since 1970, as pi messages store them. */
data class UserMessage(val content: List<ContentBlock>, val timestamp: Long)

data class AssistantMessage(
    val model: String,
    val content: List<ContentBlock>,
    val usage: Usage = Usage(),
    val stopReason: StopReason = StopReason.Pending,
    val errorMessage: String? = null,
    val failureKind: String? = null,
    val responseID: String? = null,
    val rawStopReason: String? = null,
    val timestamp: Long = System.currentTimeMillis(),
)

/** Activated skill text a tool result loaded, as iOS ActivatedSkillContext. */
data class ActivatedSkillContext(val name: String, val path: String, val content: String)

data class ToolResultMessage(
    val toolCallId: String,
    val toolName: String,
    val content: List<ContentBlock>,
    val isError: Boolean,
    val timestamp: Long,
    val providerCallID: String? = null,
    val structuredContent: kotlinx.serialization.json.JsonElement? = null,
    val activatedSkills: List<ActivatedSkillContext> = emptyList(),
)

/** A conversation message, as iOS Message. */
sealed interface Message {
    data class System(val text: String, val timestamp: Long) : Message
    data class User(val message: UserMessage) : Message
    data class Assistant(val message: AssistantMessage) : Message
    data class ToolResult(val message: ToolResultMessage) : Message
}

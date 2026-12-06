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

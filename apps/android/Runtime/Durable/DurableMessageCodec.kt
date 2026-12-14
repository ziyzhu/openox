package ai.openox.ox.runtime.durable

import ai.openox.ox.runtime.agent.AssistantMessage
import ai.openox.ox.runtime.agent.ActivatedSkillContext
import ai.openox.ox.runtime.agent.ContentBlock
import ai.openox.ox.runtime.agent.Message
import ai.openox.ox.runtime.agent.StopReason
import ai.openox.ox.runtime.agent.TextContent
import ai.openox.ox.runtime.agent.ThinkingContent
import ai.openox.ox.runtime.agent.ToolCall
import ai.openox.ox.runtime.agent.ToolResultMessage
import ai.openox.ox.runtime.agent.Usage
import ai.openox.ox.runtime.agent.UsageCost
import ai.openox.ox.runtime.agent.UserMessage
import ai.openox.ox.runtime.conversations.ConversationDates
import ai.openox.ox.runtime.conversations.string
import ai.openox.ox.runtime.files.FileItem
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.addJsonObject
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.doubleOrNull
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.put

/** Converts pi messages to and from typed messages, as iOS DurableMessageCodec. */
object DurableMessageCodec {
    /**
     * Android writes user attachments as standalone "[Attachment: /path]" text blocks; iOS marks them with oxAttachment.
     * Both decode to an attachment.
     */
    private val ATTACHMENT = Regex("^\\[Attachment: (/[^\\]]+)]$")

    fun blocks(blocks: List<ContentBlock>, profileID: String? = null): JsonArray = buildJsonArray {
        blocks.forEach { block ->
            addJsonObject {
                when (block) {
                    is ContentBlock.Text -> {
                        put("type", "text")
                        put("text", block.value.text)
                        block.value.textSignature?.let { put("textSignature", it) }
                        block.value.thoughtSignature?.let { put("oxThoughtSignature", it) }
                    }
                    is ContentBlock.Thinking -> {
                        put("type", "thinking")
                        put("thinking", block.value.thinking)
                        block.value.thinkingSignature?.let { put("thinkingSignature", it) }
                        block.value.thoughtSignature?.let { put("oxThoughtSignature", it) }
                    }
                    is ContentBlock.Call -> {
                        put("type", "toolCall")
                        put("id", block.call.id)
                        put("name", block.call.name)
                        put("arguments", block.call.arguments)
                        block.call.thoughtSignature?.let { put("thoughtSignature", it) }
                        block.call.providerItemID?.let { put("oxProviderItemID", it) }
                        block.call.providerCallID?.let { put("oxProviderCallID", it) }
                    }
                    is ContentBlock.Attachment -> {
                        put("type", "text")
                        put("text", "[Attachment: ${block.file.virtualPath ?: block.file.displayName}]")
                        put("oxAttachment", block.file.fileName)
                        profileID?.let { put("oxProfileID", it) }
                    }
                }
            }
        }
    }

    fun message(message: Message, provider: String, profileID: String? = null): JsonObject = when (message) {
        is Message.System -> buildJsonObject {
            put("role", "system")
            put("text", message.text)
            put("timestamp", message.timestamp)
        }
        is Message.User -> buildJsonObject {
            put("role", "user")
            put("content", blocks(message.message.content, profileID))
            put("timestamp", message.message.timestamp)
        }
        is Message.Assistant -> buildJsonObject {
            val assistant = message.message
            put("role", "assistant")
            put("api", "ox-native")
            put("provider", provider)
            put("model", assistant.model)
            put("content", blocks(assistant.content, profileID))
            put("usage", buildJsonObject {
                put("input", maxOf(0, assistant.usage.input - assistant.usage.cachedInput - (assistant.usage.cacheWriteInput ?: 0)))
                put("output", assistant.usage.output)
                put("cacheRead", assistant.usage.cachedInput)
                put("cacheWrite", assistant.usage.cacheWriteInput ?: 0)
                put("oxCacheWriteInputKnown", assistant.usage.cacheWriteInput != null)
                put("totalTokens", assistant.usage.totalTokens)
                put("cost", cost(assistant.usage.cost))
            })
            put("stopReason", assistant.stopReason.raw)
            assistant.errorMessage?.let { put("errorMessage", it) }
            assistant.failureKind?.let { put("oxFailureKind", it) }
            assistant.responseID?.let { put("responseId", it) }
            assistant.rawStopReason?.let { put("rawStopReason", it) }
            put("timestamp", assistant.timestamp)
        }
        is Message.ToolResult -> buildJsonObject {
            val result = message.message
            put("role", "toolResult")
            put("toolCallId", result.toolCallId)
            put("toolName", result.toolName)
            put("content", blocks(result.content, profileID))
            put("isError", result.isError)
            put("timestamp", result.timestamp)
        }
    }

    private fun cost(value: UsageCost?): JsonObject = buildJsonObject {
        put("input", 0)
        put("output", 0)
        put("cacheRead", 0)
        put("cacheWrite", 0)
        if (value == null) put("total", 0)
        else {
            put("total", value.total)
            put("totalFromProvider", value.source == UsageCost.Source.Billed)
            put("oxKnown", true)
        }
    }

    private fun cost(value: JsonObject?): UsageCost? {
        val total = (value?.get("total") as? JsonPrimitive)?.doubleOrNull ?: return null
        if ((value["oxKnown"] as? JsonPrimitive)?.booleanOrNull != true && total <= 0) return null
        val billed = (value["totalFromProvider"] as? JsonPrimitive)?.booleanOrNull == true
        return UsageCost(total, if (billed) UsageCost.Source.Billed else UsageCost.Source.Estimated)
    }

    fun decode(value: JsonElement, includeTransientReferences: Boolean = true): Message {
        val fields = value as? JsonObject ?: throw AgentRuntimeException("Invalid Pi message")
        val role = fields["role"].string() ?: throw AgentRuntimeException("Invalid Pi message")
        val timestamp = ((fields["timestamp"] as? JsonPrimitive)?.doubleOrNull ?: 0.0).toLong()
        val values = (fields["content"] as? JsonArray)?.toList()
            ?: fields["content"].string()?.let { listOf(buildJsonObject { put("type", "text"); put("text", it) }) }
            ?: emptyList()
        val content = values.filter {
            val block = it as? JsonObject
            (block?.get("oxTransientContext") as? JsonPrimitive)?.booleanOrNull != true &&
                (includeTransientReferences || block?.get("oxTransientAttachment") == null)
        }.mapNotNull { decodeBlock(it) }
        return when (role) {
            "system" -> Message.System(fields["text"].string().orEmpty(), timestamp)
            "user" -> Message.User(UserMessage(content, timestamp))
            "assistant" -> {
                val usage = fields["usage"] as? JsonObject
                fun count(key: String) = (usage?.get(key) as? JsonPrimitive)?.intOrNull ?: 0
                Message.Assistant(AssistantMessage(
                    model = fields["model"].string() ?: "unknown",
                    content = content,
                    usage = Usage(
                        input = count("input") + count("cacheRead") + count("cacheWrite"),
                        output = count("output"),
                        cachedInput = count("cacheRead"),
                        cacheWriteInput = if ((usage?.get("oxCacheWriteInputKnown") as? JsonPrimitive)?.booleanOrNull == false) null else count("cacheWrite"),
                        totalTokens = count("totalTokens"),
                        cost = cost(usage?.get("cost") as? JsonObject),
                    ),
                    stopReason = StopReason.entries.firstOrNull { it.raw == fields["stopReason"].string() } ?: StopReason.Pending,
                    errorMessage = fields["errorMessage"].string(),
                    failureKind = fields["oxFailureKind"].string(),
                    responseID = fields["responseId"].string(),
                    rawStopReason = fields["rawStopReason"].string(),
                    timestamp = timestamp,
                ))
            }
            "toolResult" -> {
                val details = fields["details"].string()?.let { encoded ->
                    runCatching { Json.parseToJsonElement(String(java.util.Base64.getDecoder().decode(encoded))) as JsonObject }.getOrNull()
                }
                Message.ToolResult(ToolResultMessage(
                    toolCallId = details?.get("toolCallId").string() ?: fields["toolCallId"].string().orEmpty(),
                    toolName = details?.get("toolName").string() ?: fields["toolName"].string().orEmpty(),
                    content = content,
                    isError = (details?.get("isError") ?: fields["isError"]).let { (it as? JsonPrimitive)?.booleanOrNull } == true,
                    timestamp = timestamp,
                    providerCallID = details?.get("providerCallID").string(),
                    structuredContent = (details?.get("diagnostics") as? JsonObject)?.get("structuredContent"),
                    activatedSkills = (details?.get("activatedSkills") as? JsonArray).orEmpty().mapNotNull { skill ->
                        val item = skill as? JsonObject ?: return@mapNotNull null
                        ActivatedSkillContext(item["name"].string().orEmpty(), item["path"].string().orEmpty(), item["content"].string().orEmpty())
                    },
                ))
            }
            else -> throw AgentRuntimeException("Unsupported Pi message role $role")
        }
    }

    private fun decodeBlock(value: JsonElement): ContentBlock? {
        val fields = value as? JsonObject ?: return null
        fields["oxAttachment"].string()?.let { name ->
            val path = ATTACHMENT.matchEntire(fields["text"].string().orEmpty())?.groupValues?.get(1)
            return ContentBlock.Attachment(FileItem(name, path))
        }
        return when (fields["type"].string()) {
            "text" -> {
                val text = fields["text"].string().orEmpty()
                ATTACHMENT.matchEntire(text)?.groupValues?.get(1)?.let { path -> ContentBlock.Attachment(FileItem(path.substringAfterLast('/'), path)) }
                    ?: ContentBlock.Text(TextContent(text, fields["textSignature"].string(), fields["oxThoughtSignature"].string()))
            }
            "thinking" -> ContentBlock.Thinking(ThinkingContent(fields["thinking"].string().orEmpty(), fields["thinkingSignature"].string(), fields["oxThoughtSignature"].string()))
            "toolCall" -> ContentBlock.Call(ToolCall(
                fields["id"].string().orEmpty(), fields["name"].string().orEmpty(), fields["arguments"] ?: JsonObject(emptyMap()),
                fields["thoughtSignature"].string(), fields["oxProviderItemID"].string(), fields["oxProviderCallID"].string(),
            ))
            "image" -> null
            else -> throw AgentRuntimeException("Unsupported Pi content block")
        }
    }

    /** Swift Codable dates in stored annotations are seconds since 2001. */
    internal fun date(value: JsonElement?): Double? = (value as? JsonPrimitive)?.doubleOrNull?.let(ConversationDates::decode)
}

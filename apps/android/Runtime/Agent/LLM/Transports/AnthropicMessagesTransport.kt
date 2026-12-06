package ai.openox.ox.runtime.agent.llm

import ai.openox.ox.runtime.agent.AssistantAssembler
import java.util.UUID
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.addJsonObject
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonArray
import kotlinx.serialization.json.putJsonObject

/** Anthropic Messages streaming, as iOS AnthropicMessagesTransport. */
internal suspend fun ModelTransports.anthropicMessages(request: ModelRequest, assembler: AssistantAssembler): String {
    val body = buildJsonObject {
        put("model", request.model.wire)
        put("max_tokens", request.maxTokens ?: request.model.outputTokens)
        val identity = if (request.provider.id == "claude-subscription") CLAUDE_SUBSCRIPTION_IDENTITY else null
        val systems = listOfNotNull(identity, request.systemPrompt.takeIf { it.isNotEmpty() })
        if (identity != null) putJsonArray("system") {
            systems.forEach { prompt ->
                addJsonObject {
                    put("type", "text")
                    put("text", prompt)
                }
            }
        } else if (request.systemPrompt.isNotEmpty()) put("system", request.systemPrompt)
        put("messages", turns(request.messages))
        if (request.model.options.adaptiveThinking) {
            putJsonObject("thinking") { put("type", "adaptive") }
            putJsonObject("output_config") { put("effort", request.effort ?: "low") }
        }
        if (request.tools.isNotEmpty()) putJsonArray("tools") {
            request.tools.forEach { tool ->
                addJsonObject {
                    put("name", tool.string("name"))
                    put("description", tool.string("description"))
                    put("input_schema", tool["parameters"] ?: JsonObject(emptyMap()))
                }
            }
        }
        put("stream", true)
        request.provider.options.extraBody.forEach { (key, value) -> put(key, value) }
    }
    var reason = "stop"
    events(request, "${request.provider.url.trimEnd('/')}/messages", body) { _, event ->
        when (event.string("type")) {
            "message_start" -> ((event["message"] as? JsonObject)?.get("usage") as? JsonObject)?.let { usage ->
                assembler.usage(usage.int("input_tokens"), usage.int("output_tokens"), usage.int("cache_read_input_tokens"))
            }
            "content_block_start" -> (event["content_block"] as? JsonObject)?.takeIf { it.string("type") == "tool_use" }?.let { block ->
                assembler.call((event.int("index") ?: 0).toString(), block.string("id") ?: "toolu_${UUID.randomUUID()}", block.string("name").orEmpty())
            }
            "content_block_delta" -> (event["delta"] as? JsonObject)?.let { delta ->
                when (delta.string("type")) {
                    "input_json_delta" -> delta.string("partial_json")?.let { assembler.arguments((event.int("index") ?: 0).toString(), it) }
                    "text_delta" -> delta.string("text")?.let(assembler::text)
                    "thinking_delta" -> delta.string("thinking")?.let(assembler::thinking)
                    "signature_delta" -> delta.string("signature")?.let(assembler::signature)
                    else -> Unit
                }
            }
            "message_delta" -> {
                if ((event["delta"] as? JsonObject)?.string("stop_reason") == "max_tokens") reason = "length"
                (event["usage"] as? JsonObject)?.let { assembler.usage(null, it.int("output_tokens"), null) }
            }
            "error" -> throw ModelFailure((event["error"] as? JsonObject)?.string("message") ?: "stream error")
            else -> Unit
        }
    }
    return reason
}


internal fun ModelTransports.turns(messages: List<JsonObject>): JsonArray {
    val turns = mutableListOf<Pair<String, MutableList<JsonObject>>>()
    fun append(role: String, block: JsonObject) {
        if (turns.lastOrNull()?.first != role) turns += role to mutableListOf()
        turns.last().second += block
    }
    messages.forEach { message ->
        val role = message.string("role")
        val text = message.string("text") ?: message.blocks("text", "text")
        if (role == "toolResult") append("user", buildJsonObject {
            put("type", "tool_result")
            put("tool_use_id", message.string("toolCallId"))
            val images = message.images()
            if (images.isEmpty()) put("content", text) else putJsonArray("content") {
                if (text.isNotEmpty()) addJsonObject {
                    put("type", "text")
                    put("text", text)
                }
                images.forEach { image ->
                    addJsonObject {
                        put("type", if (image.isPdf) "document" else "image")
                        putJsonObject("source") {
                            put("type", "base64")
                            put("media_type", image.string("mimeType"))
                            put("data", image.string("data"))
                        }
                    }
                }
            }
            put("is_error", (message["isError"] as? JsonPrimitive)?.booleanOrNull == true)
        })
        if (role !in CONVERSATION_ROLES) return@forEach
        val speaker = if (role == "assistant") "assistant" else "user"
        if (text.isNotEmpty()) append(speaker, buildJsonObject {
            put("type", "text")
            put("text", text)
        })
        message.calls().forEach { call ->
            append("assistant", buildJsonObject {
                put("type", "tool_use")
                put("id", call.string("id"))
                put("name", call.string("name"))
                put("input", call["arguments"] ?: JsonObject(emptyMap()))
            })
        }
    }
    return buildJsonArray {
        turns.forEach { (role, blocks) ->
            addJsonObject {
                put("role", role)
                put("content", JsonArray(blocks))
            }
        }
    }
}

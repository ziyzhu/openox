package ai.openox.ox.runtime.agent.llm

import ai.openox.ox.runtime.agent.AssistantAssembler
import java.util.UUID
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.addJsonObject
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonArray
import kotlinx.serialization.json.putJsonObject

/** OpenAI Responses streaming, as iOS OpenAIResponsesTransport. */
internal suspend fun ModelTransports.responses(request: ModelRequest, assembler: AssistantAssembler): String {
    val body = buildJsonObject {
        put("model", request.model.wire)
        if (request.systemPrompt.isNotEmpty()) put("instructions", request.systemPrompt)
        put("input", buildJsonArray {
            request.messages.forEach { message ->
                val role = message.string("role")
                val text = message.string("text") ?: message.blocks("text", "text")
                if (role == "toolResult") addJsonObject {
                    put("type", "function_call_output")
                    put("call_id", message.string("toolCallId"))
                    val images = message.images()
                    if (images.isEmpty()) put("output", text) else putJsonArray("output") {
                        if (text.isNotEmpty()) addJsonObject {
                            put("type", "input_text")
                            put("text", text)
                        }
                        images.forEach { image ->
                            addJsonObject {
                                if (image.isPdf) {
                                    put("type", "input_file")
                                    put("filename", "attachment.pdf")
                                    put("file_data", "data:application/pdf;base64,${image.string("data")}")
                                } else {
                                    put("type", "input_image")
                                    put("image_url", "data:${image.string("mimeType")};base64,${image.string("data")}")
                                }
                            }
                        }
                    }
                }
                if (role !in CONVERSATION_ROLES) return@forEach
                if (text.isNotEmpty()) addJsonObject {
                    put("role", if (role == "assistant") "assistant" else "user")
                    putJsonArray("content") {
                        addJsonObject {
                            put("type", if (role == "assistant") "output_text" else "input_text")
                            put("text", text)
                        }
                    }
                }
                message.calls().forEach { call ->
                    addJsonObject {
                        put("type", "function_call")
                        put("call_id", call.string("id"))
                        put("name", call.string("name"))
                        put("arguments", (call["arguments"] ?: JsonObject(emptyMap())).toString())
                    }
                }
            }
        })
        if (request.tools.isNotEmpty()) putJsonArray("tools") {
            request.tools.forEach { tool ->
                addJsonObject {
                    put("type", "function")
                    put("name", tool.string("name"))
                    put("description", tool.string("description"))
                    put("parameters", tool["parameters"] ?: JsonObject(emptyMap()))
                    put("strict", false)
                }
            }
        }
        put("stream", true)
        put("store", false)
        put("max_output_tokens", request.maxTokens ?: request.model.outputTokens)
        request.model.options.serviceTier?.let { put("service_tier", it) }
        put("prompt_cache_key", request.sessionId.ifEmpty { promptCacheKey(request.model.id, request.systemPrompt, request.tools) })
        (request.effort ?: request.provider.options.reasoningEffort)?.let { effort -> putJsonObject("reasoning") { put("effort", effort) } }
        request.provider.options.extraBody.forEach { (key, value) -> put(key, value) }
    }
    val handler = ResponsesEvents(assembler)
    if (request.provider.options.streaming == "websocket-with-sse-fallback") {
        OpenAIResponsesWebSocketPool.stream(this, request, body, handler)?.let { return it }
    }
    events(request, "${request.provider.url.trimEnd('/')}/responses", body) { _, event -> handler.handle(event) }
    return handler.reason
}

/** Applies Responses stream events to the assistant, shared by SSE and WebSocket, as iOS OpenAIResponsesTransport.consume. */
internal class ResponsesEvents(private val assembler: AssistantAssembler) {
    var reason = "stop"
        private set
    var responseId: String? = null
        private set
    var output: kotlinx.serialization.json.JsonArray? = null
        private set
    var received = false
        private set

    /** Handles one event; true when the response reached a terminal event. */
    fun handle(event: JsonObject): Boolean {
        received = true
        when (event.string("type")) {
            "response.created" -> responseId = (event["response"] as? JsonObject)?.string("id")
            "response.output_text.delta" -> event.string("delta")?.let(assembler::text)
            "response.output_item.done" -> (event["item"] as? JsonObject)?.takeIf { it.string("type") == "function_call" }?.let { item ->
                val id = item.string("call_id") ?: "call_${UUID.randomUUID()}"
                assembler.call(id, id, item.string("name").orEmpty())
                assembler.arguments(id, item.string("arguments").orEmpty())
            }
            "response.reasoning_summary_text.delta", "response.reasoning_text.delta" -> event.string("delta")?.let(assembler::thinking)
            "response.completed", "response.incomplete" -> {
                val response = event["response"] as? JsonObject
                if (event.string("type") == "response.incomplete") reason = "length"
                response?.string("id")?.let { responseId = it }
                output = response?.get("output") as? kotlinx.serialization.json.JsonArray
                (response?.get("usage") as? JsonObject)?.let { usage ->
                    assembler.usage(usage.int("input_tokens"), usage.int("output_tokens"), (usage["input_tokens_details"] as? JsonObject)?.int("cached_tokens"))
                }
                return true
            }
            "response.failed" -> throw ModelFailure((((event["response"] as? JsonObject)?.get("error")) as? JsonObject)?.string("message") ?: "The response failed")
            "error" -> throw ModelFailure(event.string("message") ?: (event["error"] as? JsonObject)?.string("message") ?: "stream error")
            else -> Unit
        }
        return false
    }
}

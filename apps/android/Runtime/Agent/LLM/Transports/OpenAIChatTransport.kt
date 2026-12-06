package ai.openox.ox.runtime.agent.llm

import ai.openox.ox.runtime.agent.AssistantAssembler
import java.util.UUID
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.addJsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonArray
import kotlinx.serialization.json.putJsonObject

/** OpenAI Chat Completions streaming, as iOS OpenAIChatTransport. */
internal suspend fun ModelTransports.chatCompletions(request: ModelRequest, assembler: AssistantAssembler): String {
    val options = request.provider.options
    val pendingMedia = mutableListOf<JsonObject>()
    val body = buildJsonObject {
        put("model", request.model.wire)
        putJsonArray("messages") {
            /** Images from tool results follow as one user message, as iOS OpenAIChatTransport.flushToolMedia. */
            fun flushMedia() {
                if (pendingMedia.isEmpty()) return
                addJsonObject {
                    put("role", "user")
                    putJsonArray("content") {
                        pendingMedia.forEach { image ->
                            addJsonObject {
                                if (image.isPdf) {
                                    put("type", "file")
                                    putJsonObject("file") {
                                        put("filename", "attachment.pdf")
                                        put("file_data", "data:application/pdf;base64,${image.string("data")}")
                                    }
                                } else {
                                    put("type", "image_url")
                                    putJsonObject("image_url") { put("url", "data:${image.string("mimeType")};base64,${image.string("data")}") }
                                }
                            }
                        }
                    }
                }
                pendingMedia.clear()
            }
            if (request.systemPrompt.isNotEmpty()) addJsonObject {
                put("role", "system")
                put("content", request.systemPrompt)
            }
            request.messages.forEach { message ->
                val role = message.string("role")
                val text = message.blocks("text", "text")
                when (role) {
                    "user", "system" -> addJsonObject {
                        put("role", role)
                        put("content", message.string("text") ?: text)
                    }
                    "assistant" -> {
                        val calls = message.calls()
                        if (text.isNotEmpty() || calls.isNotEmpty()) addJsonObject {
                            put("role", "assistant")
                            put("content", if (text.isEmpty()) JsonNull else JsonPrimitive(text))
                            val thinking = message.blocks("thinking", "thinking")
                            if (request.model.options.replayReasoning && thinking.isNotEmpty()) put("reasoning_content", thinking)
                            if (calls.isNotEmpty()) putJsonArray("tool_calls") {
                                calls.forEach { call ->
                                    addJsonObject {
                                        put("id", call.string("id"))
                                        put("type", "function")
                                        putJsonObject("function") {
                                            put("name", call.string("name"))
                                            put("arguments", (call["arguments"] ?: JsonObject(emptyMap())).toString())
                                        }
                                    }
                                }
                            }
                        }
                    }
                    "toolResult" -> {
                        addJsonObject {
                            put("role", "tool")
                            put("tool_call_id", message.string("toolCallId"))
                            put("content", text)
                        }
                        pendingMedia += message.images()
                    }
                    else -> Unit
                }
                if (role != "toolResult" && pendingMedia.isNotEmpty()) flushMedia()
            }
            flushMedia()
        }
        if (request.tools.isNotEmpty()) putJsonArray("tools") {
            request.tools.forEach { tool ->
                addJsonObject {
                    put("type", "function")
                    putJsonObject("function") {
                        put("name", tool.string("name"))
                        put("description", tool.string("description"))
                        put("parameters", tool["parameters"] ?: JsonObject(emptyMap()))
                    }
                }
            }
        }
        put("stream", true)
        putJsonObject("stream_options") { put("include_usage", true) }
        put(options.maxTokensField ?: "max_tokens", request.maxTokens ?: request.model.outputTokens)
        when (options.reasoningFormat) {
            "reasoning_effort" -> (request.effort ?: options.reasoningEffort)?.let { put("reasoning_effort", it) }
            "disable-reasoning" -> putJsonObject("reasoning") { put("enabled", false) }
            "disable-thinking" -> putJsonObject("thinking") { put("type", "disabled") }
            "disable-chat-template" -> putJsonObject("chat_template_kwargs") { put("enable_thinking", false) }
            "disable-qwen" -> put("enable_thinking", false)
            else -> Unit
        }
        options.extraBody.forEach { (key, value) -> put(key, value) }
    }
    var reason = "stop"
    events(request, "${request.provider.url.trimEnd('/')}/chat/completions", body) { _, chunk ->
        (chunk["error"] as? JsonObject)?.let { throw ModelFailure(it.string("message") ?: "stream error") }
        val choice = (chunk["choices"] as? JsonArray)?.firstOrNull() as? JsonObject
        val delta = choice?.get("delta") as? JsonObject
        (delta?.string("reasoning") ?: delta?.string("reasoning_content"))?.let(assembler::thinking)
        delta?.string("content")?.let(assembler::text)
        (delta?.get("tool_calls") as? JsonArray).orEmpty().filterIsInstance<JsonObject>().forEach { call ->
            val key = (call.int("index") ?: 0).toString()
            val function = call["function"] as? JsonObject
            val name = function?.string("name")
            if (name != null) assembler.call(key, call.string("id") ?: "call_${UUID.randomUUID()}", name)
            function?.string("arguments")?.let { assembler.arguments(key, it) }
        }
        when (choice?.string("finish_reason")) {
            "length" -> reason = "length"
            "error" -> throw ModelFailure("stream ended with finish_reason=error")
            else -> Unit
        }
        (chunk["usage"] as? JsonObject)?.let { usage ->
            assembler.usage(usage.int("prompt_tokens"), usage.int("completion_tokens"), (usage["prompt_tokens_details"] as? JsonObject)?.int("cached_tokens"))
        }
    }
    return reason
}

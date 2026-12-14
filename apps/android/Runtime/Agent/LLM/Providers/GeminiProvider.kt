package ai.openox.ox.runtime.agent.llm

import ai.openox.ox.runtime.agent.AssistantAssembler
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.addJsonObject
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonArray
import kotlinx.serialization.json.putJsonObject

/** Gemini generateContent over SSE with thought signatures replayed per part, as iOS GeminiProvider. */
internal suspend fun ModelTransports.gemini(request: ModelRequest, assembler: AssistantAssembler): String {
    val contents = mutableListOf<JsonObject>()
    request.messages.forEach { message ->
        when (message.string("role")) {
            "user" -> contents += buildJsonObject {
                put("role", "user")
                putJsonArray("parts") {
                    val text = message.string("text") ?: message.blocks("text", "text")
                    addJsonObject { put("text", text) }
                    message.images().forEach { image ->
                        addJsonObject { putJsonObject("inlineData") { put("mimeType", image.string("mimeType")); put("data", image.string("data")) } }
                    }
                }
            }
            "assistant" -> contents += buildJsonObject {
                put("role", "model")
                val parts = (message["content"] as? JsonArray).orEmpty().filterIsInstance<JsonObject>().mapNotNull { block ->
                    when (block.string("type")) {
                        "text" -> block.string("text")?.takeIf { it.isNotEmpty() || block.string("textSignature") != null }?.let { text ->
                            buildJsonObject { put("text", text); block.string("textSignature")?.let { put("thoughtSignature", it) } }
                        }
                        "thinking" -> block.string("thinkingSignature")?.let { signature ->
                            buildJsonObject { put("text", block.string("thinking").orEmpty()); put("thought", true); put("thoughtSignature", signature) }
                        }
                        "toolCall" -> buildJsonObject {
                            putJsonObject("functionCall") {
                                put("name", block.string("name"))
                                put("args", block["arguments"] ?: JsonObject(emptyMap()))
                                block.string("id")?.takeIf { !it.startsWith("call_") }?.let { put("id", it) }
                            }
                            block.string("thoughtSignature")?.takeIf { it.isNotEmpty() }?.let { put("thoughtSignature", it) }
                        }
                        else -> null
                    }
                }
                put("parts", JsonArray(parts.ifEmpty { listOf(buildJsonObject { put("text", "") }) }))
            }
            "toolResult" -> {
                val text = message.blocks("text", "text")
                val failed = (message["isError"] as? JsonPrimitive)?.booleanOrNull == true
                val part = buildJsonObject {
                    putJsonObject("functionResponse") {
                        put("name", message.string("toolName"))
                        message.string("toolCallId")?.takeIf { !it.startsWith("call_") }?.let { put("id", it) }
                        putJsonObject("response") { put(if (failed) "error" else "output", text) }
                        val images = message.images()
                        if (images.isNotEmpty()) putJsonArray("parts") {
                            images.forEach { image -> addJsonObject { putJsonObject("inlineData") { put("mimeType", image.string("mimeType")); put("data", image.string("data")) } } }
                        }
                    }
                }
                val last = contents.lastOrNull()
                val lastParts = last?.get("parts") as? JsonArray
                if (last?.string("role") == "user" && lastParts?.any { (it as? JsonObject)?.get("functionResponse") != null } == true) {
                    contents[contents.lastIndex] = JsonObject(last + ("parts" to JsonArray(lastParts + part)))
                } else contents += buildJsonObject {
                    put("role", "user")
                    putJsonArray("parts") { add(part) }
                }
            }
        }
    }
    val body = buildJsonObject {
        put("contents", JsonArray(contents))
        putJsonObject("generationConfig") {
            put("maxOutputTokens", request.maxTokens ?: request.model.outputTokens)
            putJsonObject("thinkingConfig") {
                put("includeThoughts", true)
                request.effort?.let { put("thinkingLevel", it) }
            }
        }
        if (request.systemPrompt.isNotEmpty()) putJsonObject("systemInstruction") { putJsonArray("parts") { addJsonObject { put("text", request.systemPrompt) } } }
        if (request.tools.isNotEmpty()) putJsonArray("tools") {
            addJsonObject {
                putJsonArray("functionDeclarations") {
                    request.tools.forEach { tool ->
                        addJsonObject {
                            put("name", tool.string("name"))
                            put("description", tool.string("description"))
                            put("parameters", geminiSchema(tool["parameters"] ?: JsonObject(emptyMap())))
                        }
                    }
                }
            }
        }
    }.let { built -> JsonObject(request.provider.options.extraBody.filterKeys { it !in built } + built) }
    var reason: String? = null
    var calls = 0
    val url = "${request.provider.url.trimEnd('/')}/models/${request.model.wire}:streamGenerateContent?alt=sse"
    events(request, url, body) { _, chunk ->
        val candidate = (chunk["candidates"] as? JsonArray)?.firstOrNull() as? JsonObject
        ((candidate?.get("content") as? JsonObject)?.get("parts") as? JsonArray).orEmpty().filterIsInstance<JsonObject>().forEach { part ->
            val signature = part.string("thoughtSignature")
            val thought = (part["thought"] as? JsonPrimitive)?.booleanOrNull == true
            (part["functionCall"] as? JsonObject)?.let { call ->
                calls += 1
                val id = call.string("id") ?: "call_$calls"
                assembler.call(id, id, call.string("name").orEmpty())
                assembler.arguments(id, (call["args"] ?: JsonObject(emptyMap())).toString())
                signature?.let { assembler.callSignature(id, it) }
                return@forEach
            }
            val text = part.string("text") ?: return@forEach
            when {
                signature != null -> assembler.signedPart(text, thought, signature)
                thought -> assembler.thinking(text)
                else -> assembler.text(text)
            }
        }
        candidate?.string("finishReason")?.let { finish ->
            reason = when (finish) {
                "STOP" -> "stop"
                "MAX_TOKENS" -> "length"
                else -> throw ModelFailure("Gemini stopped: $finish")
            }
        }
        (chunk["usageMetadata"] as? JsonObject)?.let { usage ->
            assembler.usage(usage.int("promptTokenCount"), (usage.int("candidatesTokenCount") ?: 0) + (usage.int("thoughtsTokenCount") ?: 0), usage.int("cachedContentTokenCount"))
        }
    }
    return reason ?: throw ModelFailure("Gemini stream ended before a finish reason")
}

/** Gemini rejects additionalProperties, uniqueItems and type arrays; nullable and anyOf replace them, as iOS normalizeToolParameters. */
internal fun ModelTransports.geminiSchema(value: JsonElement): JsonElement = when (value) {
    is JsonArray -> JsonArray(value.map(::geminiSchema))
    is JsonObject -> {
        val schema = value.mapValues { geminiSchema(it.value) }.toMutableMap()
        schema.remove("additionalProperties")
        schema.remove("uniqueItems")
        val types = (value["type"] as? JsonArray)?.mapNotNull { (it as? JsonPrimitive)?.contentOrNull }
        if (types != null) {
            schema.remove("type")
            if ("null" in types) schema["nullable"] = JsonPrimitive(true)
            val concrete = types.filter { it != "null" }
            if (concrete.size == 1) schema["type"] = JsonPrimitive(concrete[0])
            else if (concrete.isNotEmpty()) schema["anyOf"] = JsonArray(concrete.map { buildJsonObject { put("type", it) } })
        }
        JsonObject(schema)
    }
    else -> value
}

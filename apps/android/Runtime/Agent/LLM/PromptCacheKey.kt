package ai.openox.ox.runtime.agent.llm

import ai.openox.ox.platform.models.jsonString
import java.security.MessageDigest
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonArray

/** A stable 32-hex key for prompt caching from the model, system prompt and tools, as iOS promptCacheKey. */
fun promptCacheKey(modelId: String, systemPrompt: String?, tools: List<JsonObject>): String {
    val payload: JsonElement = buildJsonObject {
        put("model", modelId)
        put("systemPrompt", systemPrompt?.let(::JsonPrimitive) ?: JsonNull)
        putJsonArray("tools") {
            tools.forEach { tool ->
                add(buildJsonObject {
                    put("name", tool["name"] ?: JsonPrimitive(""))
                    put("description", tool["description"] ?: JsonPrimitive(""))
                    put("parameters", tool["parameters"] ?: JsonObject(emptyMap()))
                    put("strict", tool["strict"] ?: JsonPrimitive(true))
                })
            }
        }
    }
    return MessageDigest.getInstance("SHA-256").digest(payload.jsonString().toByteArray()).take(16).joinToString("") { "%02x".format(it) }
}

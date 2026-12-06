package ai.openox.ox.runtime.modelproviders

import ai.openox.ox.runtime.agent.llm.ModelRequest
import ai.openox.ox.runtime.agent.llm.ModelTransports
import ai.openox.ox.runtime.vm.OxFunctionError
import java.util.UUID
import kotlinx.coroutines.TimeoutCancellationException
import kotlinx.coroutines.withTimeout
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.add
import kotlinx.serialization.json.addJsonObject
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonArray
import kotlinx.serialization.json.putJsonObject

/** One bounded text generation through a configured provider, as iOS ProviderGeneration. */
internal object ProviderGeneration {
    private const val MAX_OUTPUT = 8_192
    private const val MAX_BYTES = 131_072
    private const val TIMEOUT_MS = 120_000L

    fun models(entry: ProviderEntry): JsonArray = buildJsonArray {
        entry.definition.models.forEach { model ->
            addJsonObject {
                put("id", model.id)
                put("name", model.name)
                put("available", entry.ready)
                put("contextTokens", model.contextTokens)
                put("outputTokens", model.outputTokens)
                putJsonArray("input") { (model.input ?: listOf("text")).sorted().forEach { add(it) } }
                putJsonArray("output") { (model.output ?: listOf("text")).sorted().forEach { add(it) } }
                putJsonArray("reasoningEfforts") { model.reasoningEfforts.forEach { add(it) } }
            }
        }
    }

    suspend fun generate(fields: JsonObject, entry: ProviderEntry, credential: String?, transports: ModelTransports): JsonElement {
        val modelId = (fields["model"] as? JsonPrimitive)?.contentOrNull
        val model = entry.definition.models.firstOrNull { it.id == modelId }
        val limit = (fields["maxOutputTokens"] as? JsonPrimitive)?.takeIf { !it.isString }?.intOrNull
        val entries = fields["messages"] as? JsonArray
        if (model == null || !entry.ready || limit == null || limit !in 1..MAX_OUTPUT || limit > model.outputTokens ||
            "text" !in (model.input ?: listOf("text")) || "text" !in (model.output ?: listOf("text")) || entries == null || entries.size !in 1..64) {
            throw OxFunctionError("invalid_arguments", "Choose an available text model and an output limit within 1...8192 and the model's limit")
        }
        val systemPrompt = fields["systemPrompt"]?.let {
            (it as? JsonPrimitive)?.takeIf { value -> value.isString }?.contentOrNull?.takeIf { text -> text.isNotEmpty() }
                ?: throw OxFunctionError("invalid_arguments", "systemPrompt must be nonempty text")
        }
        var bytes = systemPrompt?.toByteArray()?.size ?: 0
        val messages = entries.map { item ->
            val value = item as? JsonObject
            val role = (value?.get("role") as? JsonPrimitive)?.contentOrNull
            val content = (value?.get("content") as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull
            if (value == null || value.keys != setOf("role", "content") || role !in setOf("user", "assistant") || content.isNullOrEmpty()) {
                throw OxFunctionError("invalid_arguments", "Messages require a user or assistant role and nonempty text content")
            }
            bytes += content.toByteArray().size
            buildJsonObject {
                put("role", role)
                if (role == "user") put("text", content)
                putJsonArray("content") {
                    addJsonObject {
                        put("type", "text")
                        put("text", content)
                    }
                }
            }
        }
        if (bytes > MAX_BYTES) throw OxFunctionError("invalid_arguments", "Supplied generation text exceeds 128 KiB")
        val request = ModelRequest(
            conversationId = 0, provider = entry.definition, model = model, key = credential, sessionId = UUID.randomUUID().toString(),
            effort = model.reasoningEfforts.firstOrNull(), systemPrompt = systemPrompt.orEmpty(), messages = messages, tools = emptyList(), maxTokens = limit,
        )
        var done: JsonObject? = null
        var failure: String? = null
        try {
            withTimeout(TIMEOUT_MS) {
                transports.stream(request) { event ->
                    val fields = event as? JsonObject ?: return@stream
                    when ((fields["type"] as? JsonPrimitive)?.contentOrNull) {
                        "done" -> done = fields
                        "error" -> failure = ((fields["error"] as? JsonObject)?.get("errorMessage") as? JsonPrimitive)?.contentOrNull ?: "Provider generation failed"
                        "toolcall_end" -> failure = "Provider generation does not support tool calls"
                    }
                }
            }
        } catch (_: TimeoutCancellationException) {
            throw OxFunctionError("timeout", "Provider generation timed out after 120 seconds")
        }
        failure?.let { throw OxFunctionError("provider_failed", it) }
        val finished = done ?: throw OxFunctionError("provider_failed", "Provider stream ended without a completion")
        val reason = (finished["reason"] as? JsonPrimitive)?.contentOrNull
        if (reason != "stop" && reason != "length") throw OxFunctionError("provider_failed", "Provider generation returned an unsupported completion")
        val message = finished["message"] as? JsonObject
        val text = (message?.get("content") as? JsonArray).orEmpty().filterIsInstance<JsonObject>()
            .filter { (it["type"] as? JsonPrimitive)?.contentOrNull == "text" }.joinToString("") { (it["text"] as? JsonPrimitive)?.contentOrNull.orEmpty() }
        val usage = message?.get("usage") as? JsonObject
        fun count(key: String) = (usage?.get(key) as? JsonPrimitive)?.intOrNull ?: 0
        return buildJsonObject {
            put("id", entry.definition.id)
            put("model", model.id)
            put("text", text)
            put("stopReason", reason)
            putJsonObject("usage") {
                put("input", count("input"))
                put("output", count("output"))
                put("cachedInput", count("cacheRead"))
                put("totalTokens", count("totalTokens"))
                put("cacheWriteInput", (usage?.get("cacheWrite") as? JsonPrimitive)?.intOrNull)
            }
        }
    }
}

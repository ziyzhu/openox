package ai.openox.ox.runtime.agent.modeladapters

import ai.openox.ox.diagnostics.OxLog
import ai.openox.ox.runtime.modelproviders.ModelDefinition
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.addJsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonArray

/** Adds an error result for every tool call left unanswered, so providers accept the history, as iOS ToolExchangeAdapter. */
class ToolExchangeAdapter : ModelAdapter {
    override val id = "tool-exchange"

    override fun transform(messages: List<JsonObject>, model: ModelDefinition): List<JsonObject>? {
        val transformed = mutableListOf<JsonObject>()
        var pending = listOf<JsonObject>()
        var pendingTimestamp: Long = 0
        val repaired = mutableListOf<String>()
        fun flush() {
            pending.forEach { call ->
                transformed += buildJsonObject {
                    put("role", "toolResult")
                    put("toolCallId", call.text("id"))
                    put("toolName", call.text("name"))
                    putJsonArray("content") { addJsonObject { put("type", "text"); put("text", "No result provided") } }
                    put("isError", true)
                    put("timestamp", pendingTimestamp)
                }
                repaired += call.text("name").orEmpty()
            }
            pending = emptyList()
        }
        for (message in messages) {
            when (message.text("role")) {
                "assistant" -> {
                    flush()
                    transformed += message
                    pending = (message["content"] as? JsonArray).orEmpty().filterIsInstance<JsonObject>().filter { it.text("type") == "toolCall" }
                    pendingTimestamp = (message["timestamp"] as? JsonPrimitive)?.contentOrNull?.toDoubleOrNull()?.toLong() ?: 0
                }
                "toolResult" -> {
                    transformed += message
                    val id = message.text("toolCallId")
                    pending = pending.filter { it.text("id") != id }
                }
                "user" -> {
                    flush()
                    transformed += message
                }
                else -> transformed += message
            }
        }
        flush()
        if (repaired.isEmpty()) return null
        OxLog.warning("toolExchangeAdapter.repaired", "count" to repaired.size, "tools" to repaired.joinToString(","))
        return transformed
    }

    private fun JsonObject.text(key: String) = (this[key] as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull
}

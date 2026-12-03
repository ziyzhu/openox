package ai.openox.ox.runtime.conversations

import ai.openox.ox.runtime.LocalHost
import ai.openox.ox.runtime.LocalHost.Session
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.intOrNull

internal fun LocalHost.receive(session: Session, event: JsonObject) {
    when (event.text("type")) {
        "message_start" -> (event["message"] as? JsonObject)?.let { message ->
            if (message.text("role") == "assistant") session.live = message
        }
        "message_update" -> session.live = event["partial"] as? JsonObject
            ?: (event["changes"] as? JsonArray).orEmpty().fold(session.live) { live, change -> live?.let { applied(it, change as JsonObject) } }
        "message_end" -> {
            val committed = conversational((event["entry"] as? JsonObject)?.get("model"))
            session.messages += committed
            if (committed.any { it.text("role") == "assistant" }) {
                session.streamed = session.live
                session.live = null
            }
        }
        else -> Unit
    }
}

internal fun LocalHost.applied(message: JsonObject, change: JsonObject): JsonObject {
    val index = (change["contentIndex"] as? JsonPrimitive)?.intOrNull ?: return message
    val field = when (change.text("type")) {
        "text_delta" -> "text"
        "thinking_delta" -> "thinking"
        else -> return message
    }
    val content = (message["content"] as? JsonArray).orEmpty()
    val block = content.getOrNull(index) as? JsonObject ?: return message
    val updated = JsonObject(block + (field to JsonPrimitive(block.text(field).orEmpty() + change.text("delta").orEmpty())))
    return JsonObject(message + ("content" to JsonArray(content.toMutableList().apply { set(index, updated) })))
}

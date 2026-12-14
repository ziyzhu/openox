package ai.openox.ox.runtime.conversations.functions

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonElement

/** Encodes a value for a function result without escaping slashes, as iOS Conversation.encodeToJSON. */
object FunctionBridge {
    fun encodeToJSON(value: String): JsonElement = Json.parseToJsonElement(value)
}

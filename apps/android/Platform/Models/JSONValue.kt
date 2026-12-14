package ai.openox.ox.platform.models

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.doubleOrNull
import kotlinx.serialization.json.longOrNull

/**
 * Ox's JSON value, as iOS JSONValue. Android uses kotlinx JsonElement directly; these accessors mirror the iOS ones,
 * and [jsonString] matches its sorted-key, unescaped-slash encoding.
 */
typealias JSONValue = JsonElement

val JsonElement.stringValue: String? get() = (this as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull
val JsonElement.boolValue: Boolean? get() = (this as? JsonPrimitive)?.takeIf { !it.isString }?.booleanOrNull
val JsonElement.objectValue: JsonObject? get() = this as? JsonObject
val JsonElement.arrayValue: JsonArray? get() = this as? JsonArray
val JsonElement.intValue: Int? get() = (this as? JsonPrimitive)?.takeIf { !it.isString }?.let { value ->
    value.longOrNull?.takeIf { it in Int.MIN_VALUE..Int.MAX_VALUE }?.toInt() ?: value.doubleOrNull?.takeIf { it.isFinite() }?.let { it.toLong().takeIf { long -> long in Int.MIN_VALUE..Int.MAX_VALUE }?.toInt() }
}
val JsonElement.doubleValue: Double? get() = (this as? JsonPrimitive)?.takeIf { !it.isString }?.doubleOrNull

fun JsonElement.merging(fields: Map<String, JsonElement>): JsonElement = (this as? JsonObject)?.let { JsonObject(it + fields) } ?: this

/** Compact JSON with sorted object keys, as iOS JSONValue.jsonString. */
fun JsonElement.jsonString(): String = Json.encodeToString(JsonElement.serializer(), sortedKeys(this))

private fun sortedKeys(value: JsonElement): JsonElement = when (value) {
    is JsonObject -> JsonObject(value.toSortedMap().mapValues { sortedKeys(it.value) })
    is JsonArray -> JsonArray(value.map(::sortedKeys))
    else -> value
}

object JSONValues {
    private const val MAXIMUM_DEPTH = 512

    /** Parses JSON text, rejecting nesting deeper than iOS JSONValueParser's 512 levels; null when invalid. */
    fun parse(jsonString: String): JsonElement? {
        var depth = 0
        var deepest = 0
        var quoted = false
        var escaped = false
        for (character in jsonString) {
            when {
                escaped -> escaped = false
                quoted && character == '\\' -> escaped = true
                character == '"' -> quoted = !quoted
                quoted -> Unit
                character == '{' || character == '[' -> { depth += 1; deepest = maxOf(deepest, depth) }
                character == '}' || character == ']' -> depth -= 1
            }
        }
        if (deepest > MAXIMUM_DEPTH) return null
        return runCatching { Json.parseToJsonElement(jsonString) }.getOrNull()
    }

    val NULL: JsonElement = JsonNull
}

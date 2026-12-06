package ai.openox.ox.platform.models

import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull

/** A `{ "$secret": key, "field"? }` placeholder in action input, resolved by the Host and never shown to the model. */
data class SecretReference(val key: String, val field: String?) {
    companion object {
        const val MARKER = "\$secret"

        fun of(value: JsonElement): SecretReference? {
            val fields = value as? JsonObject ?: return null
            val key = (fields[MARKER] as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull?.takeIf { it.isNotEmpty() } ?: return null
            if (!setOf(MARKER, "field", "serviceID").containsAll(fields.keys)) return null
            val field = fields["field"]?.let { (it as? JsonPrimitive)?.takeIf { primitive -> primitive.isString }?.contentOrNull ?: return null }
            return SecretReference(key, field)
        }

        fun collect(value: JsonElement): List<SecretReference> = of(value)?.let(::listOf) ?: when (value) {
            is JsonArray -> value.flatMap(::collect)
            is JsonObject -> value.keys.sorted().flatMap { collect(value.getValue(it)) }
            else -> emptyList()
        }

        fun annotate(value: JsonElement, owner: (SecretReference) -> String): JsonElement {
            of(value)?.let { reference ->
                return JsonObject(buildMap {
                    put(MARKER, JsonPrimitive(reference.key))
                    put("serviceID", JsonPrimitive(owner(reference)))
                    reference.field?.let { put("field", JsonPrimitive(it)) }
                })
            }
            return when (value) {
                is JsonArray -> JsonArray(value.map { annotate(it, owner) })
                is JsonObject -> JsonObject(value.mapValues { annotate(it.value, owner) })
                else -> value
            }
        }
    }
}

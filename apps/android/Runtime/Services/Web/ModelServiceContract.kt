package ai.openox.ox.runtime.services.web

import ai.openox.ox.platform.models.jsonString
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull

/** Limits and schema normalization for website model actions, as iOS ModelServiceContract. */
object ModelServiceContract {
    const val MAXIMUM_SUBMISSIONS = 32
    const val MAXIMUM_RESPONSE_BYTES = 2_000_000
    const val MAXIMUM_RETAINED_RESPONSE_BYTES = 8_000_000
    const val LIST = "listModels"
    const val START = "startModelGeneration"
    const val RESUME = "continueModelGeneration"
    const val READ = "readModelGeneration"
    const val CANCEL = "cancelModelGeneration"
    val generationIDs = setOf(START, RESUME, READ, CANCEL)

    @Volatile private var standard: List<JsonObject>? = null

    /** Loads the shared standard website action contracts (ModelGuidance.standardServiceActions on iOS). */
    fun install(text: String) {
        if (standard == null) standard = ((Json.parseToJsonElement(text) as JsonObject)["web"] as JsonArray).map { it as JsonObject }
    }

    /** The standard web action contracts, in their iOS order, or empty before install. */
    val standardWebActions: List<JsonObject> get() = standard.orEmpty()

    /** The schema without descriptions, with local references inlined and required/enum sorted, for contract comparison. */
    fun normalized(value: JsonElement, definitions: Map<String, JsonElement> = emptyMap(), depth: Int = 0): JsonElement {
        require(depth <= 32) { "recursive model schema" }
        if (value is JsonArray) return JsonArray(value.map { normalized(it, definitions, depth + 1) })
        val fields = value as? JsonObject ?: return value
        val reference = (fields["\$ref"] as? JsonPrimitive)?.contentOrNull
        if (reference != null) {
            val target = definitions[reference.removePrefix("#/\$defs/")]
            require(fields.size == 1 && reference.startsWith("#/\$defs/") && target != null) { "model schema reference" }
            return normalized(target, definitions, depth + 1)
        }
        return JsonObject(fields.filterKeys { it != "description" }.mapValues { (key, field) ->
            when {
                key == "properties" && field is JsonObject -> JsonObject(field.mapValues { normalized(it.value, definitions, depth + 1) })
                (key == "required" || key == "enum") && field is JsonArray -> JsonArray(field.sortedBy { it.jsonString() })
                else -> normalized(field, definitions, depth + 1)
            }
        })
    }
}

package ai.openox.ox.platform.models

import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.doubleOrNull
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.longOrNull

/** The JSON Schema subset Ox validates action, provider and function documents against, matching iOS. */
object JSONSchemaValidator {
    data class Violation(val path: String, val message: String)

    fun validate(value: JsonElement, schema: JsonElement, definitions: Map<String, JsonElement>, allowingSecretReferences: Boolean = false): List<Violation> {
        val violations = mutableListOf<Violation>()
        check(value, schema, definitions, "$", 0, allowingSecretReferences, violations)
        return violations.take(MAX_VIOLATIONS)
    }

    fun describe(violations: List<Violation>): String = violations.joinToString("; ") { "${it.path} ${it.message}" }

    private fun check(value: JsonElement, schema: JsonElement, definitions: Map<String, JsonElement>, path: String, depth: Int, references: Boolean, violations: MutableList<Violation>) {
        if (violations.size >= MAX_VIOLATIONS) return
        if (references && SecretReference.of(value) != null) return
        if (depth >= MAX_DEPTH) {
            violations += Violation(path, "schema nesting exceeds $MAX_DEPTH levels")
            return
        }
        val rules = schema as? JsonObject ?: run {
            violations += Violation(path, "schema is not an object")
            return
        }

        rules.string("\$ref")?.let { reference ->
            val prefix = "#/\$defs/"
            if (!reference.startsWith(prefix)) {
                violations += Violation(path, "unsupported reference $reference")
                return
            }
            val name = reference.removePrefix(prefix).replace("~1", "/").replace("~0", "~")
            val target = definitions[name] ?: run {
                violations += Violation(path, "unresolved reference $reference")
                return
            }
            check(value, target, definitions, path, depth + 1, references, violations)
            if (violations.size >= MAX_VIOLATIONS) return
        }

        (rules["allOf"] as? JsonArray)?.forEach { variant ->
            check(value, variant, definitions, path, depth + 1, references, violations)
            if (violations.size >= MAX_VIOLATIONS) return
        }
        (rules["anyOf"] as? JsonArray)?.let { variants ->
            if (variants.none { all(it, value, definitions, path, depth + 1, references).isEmpty() }) violations += Violation(path, "does not match any allowed schema")
        }
        (rules["oneOf"] as? JsonArray)?.let { variants ->
            val matches = variants.count { all(it, value, definitions, path, depth + 1, references).isEmpty() }
            if (matches != 1) violations += Violation(path, "matches $matches oneOf schemas")
        }
        (rules["enum"] as? JsonArray)?.let { allowed -> if (allowed.none { same(it, value) }) violations += Violation(path, "is not an allowed value") }

        val types = when (val type = rules["type"]) {
            is JsonPrimitive -> listOfNotNull(type.contentOrNull)
            is JsonArray -> type.mapNotNull { (it as? JsonPrimitive)?.contentOrNull }
            else -> emptyList()
        }
        if (types.isNotEmpty() && types.none { matches(value, it) }) {
            violations += Violation(path, "expected ${types.joinToString(" or ")}, got ${typeName(value)}")
            return
        }

        if (value is JsonObject) {
            val properties = rules["properties"] as? JsonObject ?: JsonObject(emptyMap())
            (rules["required"] as? JsonArray).orEmpty().mapNotNull { (it as? JsonPrimitive)?.contentOrNull }.filter { it !in value }.forEach { name ->
                violations += Violation(propertyPath(path, name), "is required")
                if (violations.size >= MAX_VIOLATIONS) return
            }
            val additional = rules["additionalProperties"]
            for ((name, child) in value) {
                val childSchema = properties[name]
                when {
                    childSchema != null -> check(child, childSchema, definitions, propertyPath(path, name), depth + 1, references, violations)
                    (additional as? JsonPrimitive)?.booleanOrNull == false -> violations += Violation(propertyPath(path, name), "is not declared")
                    additional is JsonObject -> check(child, additional, definitions, propertyPath(path, name), depth + 1, references, violations)
                }
                if (violations.size >= MAX_VIOLATIONS) return
            }
        }

        if (value is JsonArray) {
            rules["items"]?.let { items ->
                value.forEachIndexed { index, child ->
                    check(child, items, definitions, "$path[$index]", depth + 1, references, violations)
                    if (violations.size >= MAX_VIOLATIONS) return
                }
            }
            rules.int("minItems")?.let { if (value.size < it) violations += Violation(path, "must contain at least $it items") }
            rules.int("maxItems")?.let { if (value.size > it) violations += Violation(path, "must contain at most $it items") }
        }

        if (value is JsonPrimitive && value.isString) {
            val count = value.content.codePointCount(0, value.content.length)
            rules.int("minLength")?.let { if (count < it) violations += Violation(path, "must contain at least $it characters") }
            rules.int("maxLength")?.let { if (count > it) violations += Violation(path, "must contain at most $it characters") }
            rules.string("pattern")?.let { pattern ->
                val expression = runCatching { Regex(pattern) }.getOrNull()
                if (expression != null && expression.find(value.content) == null) violations += Violation(path, "does not match required pattern")
            }
        }

        number(value)?.let { number ->
            (rules["minimum"] as? JsonPrimitive)?.doubleOrNull?.let { if (number < it) violations += Violation(path, "must be at least ${format(it)}") }
            (rules["maximum"] as? JsonPrimitive)?.doubleOrNull?.let { if (number > it) violations += Violation(path, "must be at most ${format(it)}") }
        }
    }

    private fun all(schema: JsonElement, value: JsonElement, definitions: Map<String, JsonElement>, path: String, depth: Int, references: Boolean) =
        mutableListOf<Violation>().also { check(value, schema, definitions, path, depth, references, it) }

    private fun matches(value: JsonElement, type: String): Boolean = when (type) {
        "null" -> value is JsonNull
        "boolean" -> value is JsonPrimitive && !value.isString && value.booleanOrNull != null
        "string" -> value is JsonPrimitive && value.isString
        "array" -> value is JsonArray
        "object" -> value is JsonObject
        "integer" -> integer(value)
        "number" -> number(value) != null
        else -> false
    }

    private fun typeName(value: JsonElement): String = when {
        value is JsonNull -> "null"
        value is JsonArray -> "array"
        value is JsonObject -> "object"
        value is JsonPrimitive && value.isString -> "string"
        value is JsonPrimitive && value.booleanOrNull != null -> "boolean"
        integer(value) -> "integer"
        else -> "number"
    }

    private fun integer(value: JsonElement) = value is JsonPrimitive && !value.isString && value !is JsonNull && value.longOrNull != null && !value.content.contains('.') && !value.content.contains('e', ignoreCase = true)

    private fun number(value: JsonElement): Double? = (value as? JsonPrimitive)?.takeIf { !it.isString && it !is JsonNull && it.booleanOrNull == null }?.doubleOrNull

    /** JSON equality where 1 and 1.0 are the same number, like iOS JSONValue comparison of decoded numbers. */
    private fun same(left: JsonElement, right: JsonElement): Boolean {
        val a = number(left)
        val b = number(right)
        return if (a != null && b != null) a == b else left == right
    }

    private fun format(number: Double): String = if (number % 1.0 == 0.0) number.toLong().toString() + ".0" else number.toString()

    private fun propertyPath(path: String, name: String): String =
        if (IDENTIFIER.matches(name)) "$path.$name" else "$path[${JsonPrimitive(name)}]"

    private fun JsonObject.string(key: String) = (this[key] as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull
    private fun JsonObject.int(key: String) = (this[key] as? JsonPrimitive)?.intOrNull

    private const val MAX_VIOLATIONS = 3
    private const val MAX_DEPTH = 128
    private val IDENTIFIER = Regex("^[A-Za-z_][A-Za-z0-9_]*$")
}

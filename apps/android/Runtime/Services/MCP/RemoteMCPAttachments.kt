package ai.openox.ox.runtime.services.mcp

import ai.openox.ox.platform.models.JSONSchemaValidator
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.put

/** Accepts {path} references for base64 tool inputs and sends file bytes, as iOS RemoteMCPAttachments. */
object RemoteMCPAttachments {
    const val MAX_BYTES = 2 * 1024 * 1024
    const val MAX_FILES = 4

    fun inputSchema(schema: JsonElement): JsonElement {
        val fields = (schema as? JsonObject)?.toMutableMap() ?: return schema
        if (fields.text("type") == "string" && fields.text("contentEncoding") == "base64") {
            return buildJsonObject {
                put("description", "Explicit binary transfer: supply {path: \"artifacts/photo.png\"} to read an authorized Profile file or granted folder file and send its bytes to this MCP server. Never print or construct base64 in model text. At most four files and 2 MiB combined per call. " + fields.text("description").orEmpty())
                put("anyOf", JsonArray(listOf(schema, buildJsonObject {
                    put("type", "object")
                    put("properties", buildJsonObject { put("path", buildJsonObject { put("type", "string"); put("minLength", 1); put("maxLength", 4096) }) })
                    put("required", JsonArray(listOf(JsonPrimitive("path"))))
                    put("additionalProperties", false)
                })))
            }
        }
        (fields["properties"] as? JsonObject)?.let { children -> fields["properties"] = JsonObject(children.mapValues { inputSchema(it.value) }) }
        listOf("items", "additionalProperties").forEach { key -> (fields[key] as? JsonObject)?.let { fields[key] = inputSchema(it) } }
        listOf("anyOf", "oneOf").forEach { key -> (fields[key] as? JsonArray)?.let { fields[key] = JsonArray(it.map(::inputSchema)) } }
        return JsonObject(fields)
    }

    suspend fun arguments(value: JsonElement, schema: JsonElement, readFile: suspend (String) -> ByteArray): JsonElement {
        var count = 0
        var bytes = 0
        suspend fun encode(value: JsonElement, schema: JsonElement, depth: Int): JsonElement {
            if (depth >= 64) throw RemoteMCPError("MCP protocol error: attachment input is too deeply nested")
            val fields = schema as? JsonObject ?: return value
            if (fields.text("type") == "string" && fields.text("contentEncoding") == "base64" && value is JsonObject) {
                val path = (value["path"] as? JsonPrimitive)?.contentOrNull
                if (value.size != 1 || path.isNullOrEmpty()) throw RemoteMCPError("MCP protocol error: binary file references require only a path")
                if (++count > MAX_FILES) throw RemoteMCPError("MCP protocol error: at most four file transfers per call")
                val data = readFile(path)
                bytes += data.size
                if (data.isEmpty() || bytes > MAX_BYTES) throw RemoteMCPError("MCP protocol error: file transfers exceed the combined 2 MiB limit or contain an empty file")
                return JsonPrimitive(java.util.Base64.getEncoder().encodeToString(data))
            }
            for (key in listOf("anyOf", "oneOf")) {
                val selected = (fields[key] as? JsonArray)?.firstOrNull { JSONSchemaValidator.validate(value, inputSchema(it), emptyMap()).isEmpty() }
                if (selected != null) return encode(value, selected, depth + 1)
            }
            if (value is JsonObject) {
                val properties = fields["properties"] as? JsonObject
                val additional = fields["additionalProperties"] as? JsonObject
                return JsonObject(value.mapValues { (key, child) -> (properties?.get(key) ?: additional)?.let { encode(child, it, depth + 1) } ?: child })
            }
            if (value is JsonArray) fields["items"]?.let { items -> return JsonArray(value.map { encode(it, items, depth + 1) }) }
            return value
        }
        return encode(value, schema, 0)
    }

    private fun Map<String, JsonElement>.text(key: String) = (this[key] as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull
}

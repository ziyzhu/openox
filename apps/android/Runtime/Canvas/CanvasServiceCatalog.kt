package ai.openox.ox.runtime.canvas

import ai.openox.ox.platform.models.JSONSchemaValidator
import ai.openox.ox.runtime.durable.AgentRuntimeException
import ai.openox.ox.runtime.vm.ToolCatalog
import java.util.UUID
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

class CanvasServiceCatalog private constructor(val schemas: JsonObject) {
    val help: JsonObject = JsonObject(schemas.mapValues { JsonPrimitive(it.value.toString()) })

    fun validate(function: String, arguments: JsonElement) {
        val schema = (schemas[function] as? JsonObject)?.get("inputSchema") ?: throw AgentRuntimeException("Function unavailable in HTML: $function")
        val violations = JSONSchemaValidator.validate(arguments, schema, emptyMap())
        if (violations.isNotEmpty()) {
            throw AgentRuntimeException("$function: ${JSONSchemaValidator.describe(violations)}\n\nFull help:\n${(help[function] as? JsonPrimitive)?.content.orEmpty()}")
        }
    }

    fun script(documentID: UUID, runtime: String): String {
        val catalog = buildJsonObject {
            put("schemas", schemas)
            put("help", help)
        }
        val identity = JsonPrimitive(documentID.toString().uppercase()).toString()
        return "$runtime\n(() => { const bridge = globalThis.${CanvasWebBridge.NAME}; try { delete globalThis.${CanvasWebBridge.NAME}; } catch (_) {} " +
            "const waiting = new Map(); let next = 0; " +
            "bridge.onmessage = event => { const reply = JSON.parse(event.data); const resolve = waiting.get(reply.requestID); if (resolve) { waiting.delete(reply.requestID); resolve(reply); } }; " +
            "const send = args => new Promise(resolve => { const requestID = ++next; waiting.set(requestID, resolve); bridge.postMessage(JSON.stringify({ ...args, documentID: $identity, requestID })); }); " +
            "const ox = globalThis.__oxCreateCanvasSDK($catalog, send); delete globalThis.__oxCreateCanvasSDK; " +
            "Object.defineProperty(globalThis, 'ox', { value: ox, writable: false, configurable: false }); })();"
    }

    companion object {
        private val excluded = setOf("ox.service.attach", "ox.service.detach", "ox.service.listAttached")

        @Volatile
        private var cached: CanvasServiceCatalog? = null

        fun of(catalog: ToolCatalog): CanvasServiceCatalog = cached ?: CanvasServiceCatalog(build(catalog)).also { cached = it }

        private fun build(catalog: ToolCatalog): JsonObject {
            val schemas = catalog.schemas.filter { it.key.startsWith("ox.service.") && it.key !in excluded }.toMutableMap()
            val invoke = schemas["ox.service.invoke"] as? JsonObject ?: return JsonObject(schemas)
            val input = invoke["inputSchema"] as? JsonObject ?: return JsonObject(schemas)
            val properties = (input["properties"] as? JsonObject).orEmpty() + ("pageUrl" to buildJsonObject {
                put("type", "string")
                put("description", "Optional execution URL override within the service domain.")
            })
            val required = JsonArray((input["required"] as? JsonArray).orEmpty().filter { it != JsonPrimitive("frameId") })
            val canvasInput = JsonObject(input + ("properties" to JsonObject(properties)) + ("required" to required))
            schemas["ox.service.invoke"] = JsonObject(
                invoke + ("inputSchema" to canvasInput) +
                    ("description" to JsonPrimitive("Invoke an attached service action. HTML uses Ox-managed website routing; session selects account/context and pageUrl optionally selects the destination.")),
            )
            return JsonObject(schemas)
        }
    }
}

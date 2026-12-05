package ai.openox.ox.runtime.rpc

import ai.openox.ox.android.remote.HostError
import ai.openox.ox.diagnostics.OxLog
import ai.openox.ox.platform.Device
import ai.openox.ox.runtime.LocalHost
import ai.openox.ox.runtime.LocalHost.Companion.INVALID_PARAMS
import ai.openox.ox.runtime.conversations.identifier
import ai.openox.ox.runtime.conversations.session
import ai.openox.ox.runtime.vm.ExecutionOutput
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.add
import kotlinx.serialization.json.addJsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonArray
import kotlinx.serialization.json.putJsonObject

internal suspend fun LocalHost.handleVMInspect(params: JsonObject): JsonElement {
    val catalog = catalog.await()
    val bound = params.text("sessionId")?.let { session(JsonObject(mapOf("conversationId" to JsonPrimitive(it)))) }
        ?: active?.let { sessions[it] }
    val roots = bound?.let { session ->
        val output = tools.await().evaluate(session.number, "return (await ox.fs.ls({ path: '', purpose: 'Inspect filesystem' }))")
        output.failure?.let { throw HostError.Rpc(INVALID_PARAMS, it) }
        output.lines.lastOrNull().orEmpty().lines().filter { it.isNotBlank() && !it.startsWith("[") }.map { it.trimEnd('/') }
    }.orEmpty()
    return buildJsonObject {
        putJsonObject("value") {
            putJsonObject("host") {
                put("kind", Device.HOST_KIND)
                put("mode", Device.hostMode)
                put("transport", "websocket")
            }
            putJsonObject("vm") {
                put("contract", "ox")
                put("engine", "quickjs")
                put("lifetime", "profile")
                put("sessionBinding", "conversation")
                put("functionCount", catalog.names.size)
            }
            if (bound == null) put("session", null as String?) else putJsonObject("session") {
                put("id", identifier(bound.number))
                put("temporary", false)
            }
            putJsonArray("vfsRoots") { roots.forEach { add(it) } }
        }
    }
}

internal suspend fun LocalHost.handleVMFunctions(params: JsonObject): JsonElement {
    val catalog = catalog.await()
    val schemas = catalog.schemas
    val name = params.text("function")
    return buildJsonObject {
        putJsonObject("value") {
            if (name == null) {
                put("functions", schemas)
            } else {
                val schema = schemas[name] ?: throw HostError.Rpc(INVALID_PARAMS, "unknown VM function: $name")
                put("name", name)
                put("schema", schema)
                put("help", catalog.help[name] ?: JsonPrimitive(name))
            }
        }
    }
}

internal suspend fun LocalHost.handleVMCall(params: JsonObject): JsonElement {
    val function = params.text("function") ?: throw HostError.Rpc(INVALID_PARAMS, "missing function")
    val arguments = params["arguments"] as? JsonObject ?: throw HostError.Rpc(INVALID_PARAMS, "VM function arguments must be an object")
    if (function !in catalog.await().names) throw HostError.Rpc(INVALID_PARAMS, "unknown VM function: $function")
    return executeVM(params, "return await $function($arguments);", "call", "function" to function)
}

internal suspend fun LocalHost.handleVMEval(params: JsonObject): JsonElement {
    val script = params.text("script")?.takeIf { it.isNotEmpty() } ?: throw HostError.Rpc(INVALID_PARAMS, "missing script")
    return executeVM(params, script, "eval", "bytes" to script.length)
}

private suspend fun LocalHost.executeVM(params: JsonObject, source: String, label: String, detail: Pair<String, Any?>): JsonElement {
    val session = params.text("sessionId")?.let { session(JsonObject(mapOf("conversationId" to JsonPrimitive(it)))) }
        ?: active?.let { sessions[it] } ?: throw HostError.Rpc(INVALID_PARAMS, "no active VM session")
    OxLog.debug("vm.$label", "conversation" to session.number, detail)
    val output: ExecutionOutput = tools.await().evaluate(session.number, source)
    output.failure?.let { failure -> throw HostError.Rpc(INVALID_PARAMS, failure) }
    return buildJsonObject {
        put("value", output.value ?: JsonPrimitive(null as String?))
        putJsonArray("logs") {
            output.printed.forEach { log ->
                addJsonObject {
                    put("level", log.level)
                    put("message", log.message)
                }
            }
        }
    }
}

private fun JsonObject.text(key: String): String? = (this[key] as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull

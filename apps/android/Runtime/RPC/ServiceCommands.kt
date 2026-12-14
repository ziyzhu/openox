package ai.openox.ox.runtime.rpc

import ai.openox.ox.android.remote.HostError
import ai.openox.ox.diagnostics.OxLog
import ai.openox.ox.runtime.LocalHost
import ai.openox.ox.runtime.LocalHost.Companion.INVALID_PARAMS
import ai.openox.ox.runtime.vm.OxFunctionError
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import ai.openox.ox.runtime.services.string
import ai.openox.ox.runtime.services.debugEvaluate
import ai.openox.ox.runtime.services.forgetDebugPages
import ai.openox.ox.runtime.services.invokeFromClient
import ai.openox.ox.runtime.services.loginState
import ai.openox.ox.runtime.services.reloadProfileConfiguration
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.add
import kotlinx.serialization.json.addJsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonArray

internal suspend fun LocalHost.serviceRows(): JsonElement {
    val catalog = services.catalog()
    icons.warm(catalog.mapNotNull { it.manifest.string("faviconUrl") })
    return buildJsonObject {
        putJsonArray("services") {
            catalog.forEach { service ->
                addJsonObject {
                    put("domain", service.domain)
                    put("title", service.name)
                    put("phase", "ready")
                    put("navigation", "idle")
                    put("activeInvocations", 0)
                    put("queuedInvocations", 0)
                    put("pendingEvaluations", 0)
                    put("pageCount", 0)
                    put("signIn", if (service.sessions) "unknown" else "notRequired")
                    icons.cached(service.manifest.string("faviconUrl"))?.let { put("favicon", it) }
                    put("manifest", service.manifest)
                    putJsonArray("actions") {
                        val standard = service.standard
                        standard.mapNotNull { id -> service.actions.firstOrNull { it.string("id") == id } }.forEach { add(JsonObject(it + ("standard" to JsonPrimitive(true)))) }
                        service.actions.filter { it.string("id") !in standard }.forEach { add(it) }
                    }
                }
            }
        }
    }
}

internal suspend fun LocalHost.handleInvokeAction(params: JsonObject): JsonElement {
    val domain = params.text("domain")?.takeIf { it.isNotEmpty() } ?: throw HostError.Rpc(INVALID_PARAMS, "missing id/domain/action")
    val action = params.text("action")?.takeIf { it.isNotEmpty() } ?: throw HostError.Rpc(INVALID_PARAMS, "missing id/domain/action")
    val input = when (val args = params["args"]) {
        null, is JsonNull -> JsonObject(emptyMap())
        is JsonObject -> args
        else -> throw HostError.Rpc(INVALID_PARAMS, "args must be an object")
    }
    val session = active?.let { sessions[it] } ?: throw HostError.Rpc(INVALID_PARAMS, "session unavailable")
    OxLog.debug("profileRPC.services.invoke", "domain" to domain, "action" to action)
    val value = serviceCall { services.invokeFromClient(session.number, domain, action, input, params["session"] as? JsonObject, (params["approve"] as? JsonPrimitive)?.booleanOrNull) }
    return buildJsonObject { put("value", value) }
}

internal suspend fun LocalHost.handleEvaluate(params: JsonObject): JsonElement {
    val domain = params.text("domain")?.takeIf { it.isNotEmpty() } ?: throw HostError.Rpc(INVALID_PARAMS, "missing id/domain/script")
    val script = params.text("script")?.takeIf { it.isNotEmpty() } ?: throw HostError.Rpc(INVALID_PARAMS, "missing id/domain/script")
    val session = active?.let { sessions[it] } ?: throw HostError.Rpc(INVALID_PARAMS, "session unavailable")
    return buildJsonObject { put("value", serviceCall { services.debugEvaluate(session.number, domain, script) }) }
}

internal suspend fun LocalHost.handleRefreshServiceAuth(params: JsonObject): JsonElement {
    val domain = params.text("domain")?.takeIf { it.isNotEmpty() } ?: throw HostError.Rpc(INVALID_PARAMS, "missing id/domain")
    val session = active?.let { sessions[it] } ?: throw HostError.Rpc(INVALID_PARAMS, "session unavailable")
    return buildJsonObject { put("value", serviceCall { services.loginState(session.number, domain) }) }
}

internal suspend fun LocalHost.handleSyncServices(): JsonElement {
    services.forgetDebugPages()
    serviceCatalog.reloadProfileConfiguration()
    val count = services.catalog().size
    OxLog.debug("profileRPC.services.sync", "services" to count)
    return buildJsonObject {
        put("head", JsonNull)
        putJsonArray("changed") {}
        put("services", count)
    }
}

private suspend fun <T> serviceCall(body: suspend () -> T): T = try {
    body()
} catch (error: OxFunctionError) {
    throw HostError.Rpc(INVALID_PARAMS, error.message ?: "The service operation failed")
}

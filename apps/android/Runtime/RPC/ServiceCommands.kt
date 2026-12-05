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
    val value = try {
        services.invokeFromClient(session.number, domain, action, input, params["session"] as? JsonObject, (params["approve"] as? JsonPrimitive)?.booleanOrNull)
    } catch (error: OxFunctionError) {
        throw HostError.Rpc(INVALID_PARAMS, error.message ?: "The service action failed")
    }
    return buildJsonObject { put("value", value) }
}

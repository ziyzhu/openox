package ai.openox.ox.runtime.rpc

import ai.openox.ox.runtime.LocalHost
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

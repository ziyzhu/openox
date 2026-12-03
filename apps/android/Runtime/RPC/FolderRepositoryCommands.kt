package ai.openox.ox.runtime.rpc

import ai.openox.ox.runtime.LocalHost
import ai.openox.ox.runtime.services.ServiceBundle
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.addJsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonArray

internal fun LocalHost.handleListRepositories(): JsonElement = buildJsonObject {
    putJsonArray("repositories") {
        addJsonObject {
            put("id", "builtin")
            put("name", ServiceBundle.name(bundle))
            put("provenance", "bundled")
            put("enabled", true)
            put("state", "ready")
        }
        addJsonObject {
            put("id", "local")
            put("name", "Local")
            put("provenance", "local")
            put("enabled", true)
            put("state", "ready")
        }
    }
}

package ai.openox.ox.runtime.conversations

import ai.openox.ox.runtime.LocalHost
import ai.openox.ox.runtime.LocalHost.Companion.FILE_ROOTS
import ai.openox.ox.runtime.LocalHost.Companion.HOST_ID
import ai.openox.ox.runtime.services.ServiceBundle
import ai.openox.ox.runtime.services.Services
import ai.openox.ox.runtime.vm.ToolCatalog
import android.content.Context
import java.io.File
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.add
import kotlinx.serialization.json.addJsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonArray
import kotlinx.serialization.json.putJsonObject

internal fun LocalHost.hostContext(catalog: ToolCatalog) = buildJsonObject {
    putJsonObject("active") {
        put("hostID", HOST_ID)
        put("profileID", profileId)
    }
    putJsonArray("hosts") {
        addJsonObject {
            put("hostID", HOST_ID)
            put("profileID", profileId)
            putJsonArray("functions") { catalog.names.forEach { add(it) } }
            putJsonArray("serviceKinds") { add("web") }
            put("presentation", "conversation-bubbles")
            put("externalFiles", false)
        }
    }
}

internal suspend fun LocalHost.turnState(conversation: Int, catalog: ToolCatalog) = buildJsonObject {
    putJsonArray("skills") {
        ServiceBundle.skills(bundle).forEach { (name, description) ->
            addJsonObject {
                put("name", name)
                put("description", description)
            }
        }
    }
    putJsonArray("skillConflicts") {}
    putJsonArray("services") {
        services.attachedServices(conversation).forEach { service ->
            addJsonObject {
                put("domain", service.domain)
                service.description?.let { put("description", it) }
            }
        }
    }
    putJsonArray("filePaths") {}
    putJsonArray("fileRoots") { FILE_ROOTS.forEach { add(it) } }
    put("storageMode", "persisted")
    put("responseLanguage", JsonNull)
    put("hostContext", hostContext(catalog))
}

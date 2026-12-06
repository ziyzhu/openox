package ai.openox.ox.runtime.conversations

import ai.openox.ox.runtime.LocalHost
import ai.openox.ox.runtime.LocalHost.Companion.FILE_ROOTS
import ai.openox.ox.platform.Device
import ai.openox.ox.platform.models.AppLocale
import ai.openox.ox.runtime.services.Services
import ai.openox.ox.runtime.vm.ToolCatalog
import android.content.Context
import java.io.File
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.add
import kotlinx.serialization.json.addJsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonArray
import kotlinx.serialization.json.putJsonObject

internal fun LocalHost.deviceContext(catalog: ToolCatalog) = buildJsonObject {
    putJsonObject("active") {
        put("deviceID", Device.qualifiedID)
        put("profileID", profileId)
    }
    putJsonArray("devices") {
        addJsonObject {
            put("deviceID", Device.qualifiedID)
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
        skills.all.forEach { skill ->
            addJsonObject {
                put("name", skill.name)
                put("description", skill.description)
            }
        }
    }
    putJsonArray("skillConflicts") {
        val selected = skills.all.map { it.name }.toSet()
        skills.conflicts.filter { (name, _) -> name !in selected }.forEach { (name, _) -> add(name) }
    }
    putJsonArray("services") {
        services.attachedServices(conversation).forEach { service ->
            addJsonObject {
                put("domain", service.domain)
                service.description?.let { put("description", it) }
            }
        }
        services.attachedMcp(conversation).forEach { service ->
            addJsonObject {
                put("domain", service.domain)
                put("description", service.description ?: "Remote MCP server ${service.name}")
            }
        }
    }
    putJsonArray("filePaths") {}
    putJsonArray("grantedFolders") {
        folders.grants(profileId).forEach { grant ->
            addJsonObject {
                put("path", "mounts/${grant.id}")
                put("name", grant.name)
            }
        }
    }
    putJsonArray("fileRoots") { FILE_ROOTS.forEach { add(it) } }
    put("storageMode", "persisted")
    put("responseLanguage", AppLocale.get(application).responseLanguage)
    put("deviceContext", deviceContext(catalog))
}

package ai.openox.ox.runtime.rpc

import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.JsonObject
import kotlinx.coroutines.withContext
import kotlinx.coroutines.Dispatchers
import ai.openox.ox.runtime.services.native.DeviceFolderStore
import ai.openox.ox.runtime.services.FolderPicker
import ai.openox.ox.runtime.LocalHost.Companion.INVALID_PARAMS
import ai.openox.ox.android.remote.HostError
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

internal fun LocalHost.handleListFolderGrants(): JsonElement = buildJsonObject {
    putJsonArray("folders") { folders.grants(profileId).forEach { add(folderRow(it.id, it.name)) } }
    putJsonArray("unassignedFolders") { folders.grants.filter { it.profileId == null }.forEach { add(folderRow(it.id, it.name)) } }
}

internal suspend fun LocalHost.handleMountFolder(): JsonElement {
    val tree = try {
        FolderPicker.choose()
    } catch (error: IllegalStateException) {
        throw HostError.Rpc(INVALID_PARAMS, error.message ?: "Folder access is unavailable")
    }
    val grant = withContext(Dispatchers.IO) { folders.add(tree, profileId) }
    return buildJsonObject { put("folder", folderRow(grant.id, grant.name)) }
}

internal fun LocalHost.handleAssignFolder(params: JsonObject): JsonElement {
    folderAction { folders.assign(grantId(params), profileId) }
    return JsonObject(emptyMap())
}

internal fun LocalHost.handleUnmountFolder(params: JsonObject): JsonElement {
    folderAction { folders.remove(grantId(params), profileId) }
    return JsonObject(emptyMap())
}

private fun grantId(params: JsonObject) = (params["grantId"] as? JsonPrimitive)?.contentOrNull?.takeIf { it.isNotEmpty() && it.length <= 100 }
    ?: throw HostError.Rpc(INVALID_PARAMS, "provide a grantId")

private inline fun folderAction(action: () -> Unit) = try {
    action()
} catch (error: DeviceFolderStore.StoreError) {
    throw HostError.Rpc(INVALID_PARAMS, error.message ?: "Folder access failed")
}

private fun folderRow(id: String, name: String) = buildJsonObject {
    put("id", id)
    put("name", name)
}

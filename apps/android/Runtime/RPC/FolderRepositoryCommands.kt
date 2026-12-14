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
import ai.openox.ox.runtime.services.repository.Repository
import ai.openox.ox.runtime.services.repository.connectMountedRepository
import kotlinx.coroutines.sync.withLock
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.addJsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonArray

internal suspend fun LocalHost.handleListRepositories(): JsonElement = buildJsonObject {
    putJsonArray("repositories") { repository.monoRepository().repositories.forEach { add(repositoryRow(it)) } }
}

internal suspend fun LocalHost.handleConnectRepositoryFolder(params: JsonObject): JsonElement {
    val path = (params["path"] as? JsonPrimitive)?.contentOrNull ?: throw HostError.Rpc(INVALID_PARAMS, "provide a path")
    val id = try {
        repository.lock.withLock { repository.connectMountedRepository(path) }
    } catch (error: Repository.Failure) {
        throw HostError.Rpc(INVALID_PARAMS, error.message ?: "The mounted repository is unavailable")
    }
    val descriptor = repository.monoRepository().repositories.firstOrNull { it.id == id && it.state == Repository.State.Ready }
        ?: throw HostError.Rpc(INVALID_PARAMS, "Mounted repository is unavailable; inspect repositories and folder access")
    return buildJsonObject { put("repository", repositoryRow(descriptor)) }
}

internal suspend fun LocalHost.handleDisconnectRepositoryFolder(params: JsonObject): JsonElement {
    val id = (params["repositoryId"] as? JsonPrimitive)?.contentOrNull ?: throw HostError.Rpc(INVALID_PARAMS, "provide a repositoryId")
    try {
        repository.lock.withLock { repository.mounted.disconnect(id) }
    } catch (error: IllegalStateException) {
        throw HostError.Rpc(INVALID_PARAMS, error.message ?: "Unknown mounted repository")
    }
    repository.monoRepository()
    return JsonObject(emptyMap())
}

private fun repositoryRow(descriptor: Repository.Descriptor) = buildJsonObject {
    put("id", descriptor.id)
    put("name", descriptor.name)
    put("provenance", descriptor.provenance.raw)
    put("enabled", descriptor.isEnabled)
    when (val state = descriptor.state) {
        Repository.State.Ready -> put("state", "ready")
        is Repository.State.Failed -> {
            put("state", "failed")
            put("error", state.message)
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

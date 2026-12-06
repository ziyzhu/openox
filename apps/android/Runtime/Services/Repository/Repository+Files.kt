package ai.openox.ox.runtime.services.repository

import ai.openox.ox.diagnostics.OxLog
import ai.openox.ox.runtime.LocalHost
import ai.openox.ox.runtime.services.native.DeviceFolderStore
import androidx.core.net.toUri
import java.io.File
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext

/**
 * A readable copy of a repository inside a granted folder. iOS reads mounted repositories in place through file
 * coordination; Android folders are document trees, so Ox mirrors the subfolder into its cache on each load.
 */
internal suspend fun LocalHost.mountedRepositoryRoot(grantId: String, relativePath: List<String>): File = withContext(Dispatchers.IO) {
    val grant = try {
        folders.requireGrant(grantId, profileId)
    } catch (error: DeviceFolderStore.StoreError) {
        throw Repository.Failure(error.message ?: "Folder is not granted")
    }
    val tree = grant.uri.toUri()
    val document = folders.resolve(grant, relativePath) ?: throw Repository.Failure("mounts/$grantId/${relativePath.joinToString("/")} was not found")
    val mirror = File(application.cacheDir, "mounted-repositories/$grantId/${relativePath.joinToString("/")}")
    val staging = File(mirror.parentFile, ".${mirror.name}.staging")
    staging.deleteRecursively()
    var files = 0
    var bytes = 0L
    fun copy(documentId: String, target: File) {
        target.mkdirs()
        folders.children(tree, documentId).forEach { entry ->
            if (entry.name.startsWith(".") || entry.name.contains('/')) return@forEach
            val child = File(target, entry.name)
            if (entry.directory) copy(entry.documentId, child) else {
                files += 1
                bytes += entry.size
                if (files > MAX_FILES || bytes > MAX_BYTES) throw Repository.Failure("The mounted repository exceeds the $MAX_FILES file or 64 MiB limit")
                child.writeBytes(folders.read(tree, entry.documentId))
            }
        }
    }
    copy(document, staging)
    mirror.deleteRecursively()
    mirror.parentFile?.mkdirs()
    if (!staging.renameTo(mirror)) throw Repository.Failure("Could not read the mounted repository")
    OxLog.info("repository.mounted.mirrored", "grant" to grantId, "files" to files, "bytes" to bytes)
    mirror
}

private const val MAX_FILES = 10_000
private const val MAX_BYTES = 64L * 1024 * 1024

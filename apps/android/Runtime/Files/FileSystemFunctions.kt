package ai.openox.ox.runtime.files

import ai.openox.ox.diagnostics.OxLog
import ai.openox.ox.runtime.LocalHost
import ai.openox.ox.runtime.profile.DurableProfileFile
import ai.openox.ox.runtime.profile.copyFile
import ai.openox.ox.runtime.profile.readFileData
import kotlinx.serialization.json.Json
import kotlinx.coroutines.CancellationException
import ai.openox.ox.runtime.vm.OxFunctionError
import java.io.File
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.put

fun fileMutationKey(location: VirtualFileSystem.Location, root: File): String {
    val path = location.path.lowercase()
    if (location is VirtualFileSystem.Location.RepositoryItem) return "repositories:$path"
    return when (location.area) {
        VirtualFileSystem.Area.Files, is VirtualFileSystem.Area.DeviceFolder -> "files:$path"
        else -> "profile:${root.canonicalPath.lowercase()}:$path"
    }
}

internal suspend fun LocalHost.fileMedia(conversation: Int, path: String): Triple<String, String, ByteArray> {
    if (path.startsWith("services/")) return serviceFileMedia(conversation, path)
    val name = path.substringAfterLast('/')
    val bytes = if (path.startsWith("mounts/")) {
        try {
            files.mountedBytes(path).second
        } catch (error: Exception) {
            throw OxFunctionError("not_found", error.message ?: "File not found: $path")
        }
    } else {
        val resolved = path.trimStart('/')
        try {
            if (VideoTransmission.isMovie(name)) {
                val stat = runtime.command(buildJsonObject { put("action", "fileStat"); put("path", resolved); put("byPath", '/' in resolved) }) as? JsonObject
                val descriptor = stat?.get("file") as? JsonObject
                if (descriptor != null) {
                    val record = mediaJson.decodeFromJsonElement(DurableProfileFile.serializer(), descriptor)
                    val video = VideoTransmission.modelInput(application, descriptor, name) { copyFile(record, it) }
                    if (video != null) return Triple(video.second, "video/mp4", video.first)
                }
            }
            readFileData(resolved)
        } catch (error: CancellationException) { throw error }
        catch (error: Exception) {
            OxLog.warning("fileMedia.read.failed", error, "path" to resolved)
            throw OxFunctionError("not_found", error.message ?: "File not found: $path")
        }
    }
    if (bytes.size > 32 * 1024 * 1024) throw OxFunctionError("too_large", "File exceeds the 32 MiB limit")
    val mimeType = android.webkit.MimeTypeMap.getSingleton().getMimeTypeFromExtension(name.substringAfterLast('.', "").lowercase()) ?: "application/octet-stream"
    return Triple(name, mimeType, bytes)
}

private val mediaJson = Json { ignoreUnknownKeys = true }

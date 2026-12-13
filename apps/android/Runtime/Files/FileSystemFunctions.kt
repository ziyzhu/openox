package ai.openox.ox.runtime.files

import ai.openox.ox.diagnostics.OxLog
import ai.openox.ox.runtime.LocalHost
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
    val name = path.substringAfterLast('/')
    val bytes = if (path.startsWith("mounts/")) {
        try {
            files.mountedBytes(path).second
        } catch (error: Exception) {
            throw OxFunctionError("not_found", error.message ?: "File not found: $path")
        }
    } else {
        val resolved = path.trimStart('/')
        val read = try {
            runtime.command(buildJsonObject {
                put("action", "fileRead")
                put("path", resolved)
            }) as? JsonObject
        } catch (error: Exception) {
            OxLog.warning("fileMedia.read.failed", error, "path" to resolved)
            throw OxFunctionError("not_found", "File not found: $path")
        }
        (read?.get("base64") as? JsonPrimitive)?.contentOrNull?.let { java.util.Base64.getDecoder().decode(it) }
            ?: (read?.get("content") as? JsonPrimitive)?.contentOrNull?.toByteArray()
            ?: throw OxFunctionError("not_found", "File not found: $path")
    }
    if (bytes.size > 32 * 1024 * 1024) throw OxFunctionError("too_large", "File exceeds the 32 MiB limit")
    val mimeType = android.webkit.MimeTypeMap.getSingleton().getMimeTypeFromExtension(name.substringAfterLast('.', "").lowercase()) ?: "application/octet-stream"
    return Triple(name, mimeType, bytes)
}

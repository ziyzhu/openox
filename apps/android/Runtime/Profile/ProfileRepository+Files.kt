package ai.openox.ox.runtime.profile

import ai.openox.ox.diagnostics.OxLog
import ai.openox.ox.runtime.LocalHost
import ai.openox.ox.runtime.durable.AgentRuntimeException
import ai.openox.ox.runtime.durable.DurableFiles
import ai.openox.ox.runtime.files.FileError
import ai.openox.ox.runtime.files.FileItem
import ai.openox.ox.runtime.files.FileLimits
import ai.openox.ox.runtime.files.FileStore
import java.io.File
import java.util.Base64
import java.util.UUID
import kotlin.coroutines.coroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.int
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.put

@Serializable
data class DurableProfileFile(
    val path: String,
    val size: Long,
    val mtime: Double,
    val binary: Boolean,
    val saved: Boolean,
    val sha256: String? = null,
    val reference: String? = null,
    val aliases: List<String>? = null,
)

@Serializable
private data class DurableFileRecord(
    val path: String,
    val size: Long,
    val sha256: String,
    val binary: Boolean,
    val saved: Boolean,
    val reference: String? = null,
    val hidden: Boolean? = null,
    val aliases: List<String>? = null,
) {
    fun file(): FileItem = FileItem(reference ?: path.substringAfterLast('/'), "/$path")
}

private val recordJson = Json { ignoreUnknownKeys = true }
private val sha256Pattern = Regex("^[a-f0-9]{64}$")

private fun corrupt() = AgentRuntimeException("Profile file metadata is corrupt")

internal suspend fun LocalHost.profileFiles(prefix: String): List<DurableProfileFile> {
    val files = mutableListOf<DurableProfileFile>()
    var cursor: String? = null
    do {
        coroutineContext.ensureActive()
        val (page, next) = profileFilesPage(prefix, cursor)
        files += page
        cursor = next
    } while (cursor != null)
    if (files.map { it.path }.toSet().size != files.size) throw corrupt()
    return files
}

internal suspend fun LocalHost.profileFilesPage(prefix: String, cursor: String? = null): Pair<List<DurableProfileFile>, String?> {
    val result = runtime.command(buildJsonObject {
        put("action", "fileList")
        put("prefix", prefix)
        put("limit", PAGE)
        put("fileCursor", cursor?.let(::JsonPrimitive) ?: JsonNull)
    }) as? JsonObject ?: throw corrupt()
    val values = result["files"] as? JsonArray ?: throw corrupt()
    val nextValue = result["next"]
    val next = (nextValue as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull
    if (values.size > PAGE || (nextValue != null && nextValue !is JsonNull && next == null)) throw corrupt()
    val files = values.map { recordJson.decodeFromJsonElement(DurableProfileFile.serializer(), it) }
    if (!files.all { it.path.startsWith(prefix) && it.size in 0..DurableFiles.STORED_BYTES && it.mtime.isFinite() && it.mtime >= 0 } ||
        (next != null && (next != files.lastOrNull()?.path || next == cursor))
    ) {
        throw corrupt()
    }
    return files to next
}

internal suspend fun LocalHost.removeProfileFile(path: String) {
    runtime.command(buildJsonObject {
        put("action", "fileRemove")
        put("path", path)
    })
}

internal suspend fun LocalHost.profileFileItems(): List<FileItem> = profileFiles("").filter { it.reference != null }.map { file ->
    val name = file.reference!!
    if (profileFileName(name) != name || file.sha256?.let(sha256Pattern::matches) != true) throw corrupt()
    FileItem(name, "/${file.path}")
}.sortedBy { it.displayName.lowercase() }

internal suspend fun LocalHost.profileFileItem(named: String): FileItem = requiredFileRecord(named).file()

internal suspend fun LocalHost.importFile(data: ByteArray, suggestedName: String, conversation: Int? = null): FileItem {
    val name = importName(suggestedName, conversation)
    return writeFile(data, name, conversation)
}

private suspend fun LocalHost.importName(suggestedName: String, conversation: Int?): String {
    if (conversation == null) return availableFileName(suggestedName)
    val folder = "conversations/$conversation"
    val cleaned = FileStore.sanitizedFilename(suggestedName)
    val taken = profileFiles("$folder/").map { it.path.lowercase() }.toSet()
    val free = { name: String -> "$folder/$name".lowercase() !in taken }
    if (free(cleaned)) return cleaned
    return FileStore.numberedFilenames(cleaned).firstOrNull(free) ?: versionedFileName(cleaned)
}

private suspend fun LocalHost.filePath(name: String, conversation: Int?): String =
    if (conversation == null) fileRecord(name)?.path ?: "imports/$name" else "conversations/$conversation/$name"

internal suspend fun LocalHost.writeFile(data: ByteArray, named: String, conversation: Int? = null): FileItem {
    val name = profileFileName(named)
    if (data.size > FileLimits.FILE_BYTES) throw FileError.FileTooLarge(data.size.toLong(), FileLimits.FILE_BYTES.toLong())
    val item = FileItem(name)
    val text = if (item.kind == FileItem.Kind.Text || item.kind == FileItem.Kind.Html) fileText(data) else null
    val path = filePath(name, conversation)
    runtime.command(buildJsonObject {
        if (text != null) {
            put("action", "fileWrite")
            put("text", text)
        } else {
            put("action", "fileWriteBinary")
            put("base64", Base64.getEncoder().encodeToString(data))
        }
        put("path", path)
    })
    val published = profileFileItem(path)
    OxLog.info("ProfileRepository.file", "operation" to "publish", "profile" to profileId, "bytes" to data.size, "binary" to (text == null))
    return published
}

internal suspend fun LocalHost.renameFile(named: String, newName: String): FileItem {
    val record = requiredFileRecord(named)
    val destination = profileFileName(newName)
    if (destination == record.path.substringAfterLast('/')) return profileFileItem(named)
    val relative = (record.path.split('/').dropLast(1) + destination).joinToString("/")
    runtime.command(buildJsonObject {
        put("action", "fileMove")
        put("path", record.path)
        put("prefix", relative)
    })
    OxLog.info("ProfileRepository.file", "operation" to "move", "profile" to profileId)
    return profileFileItem(relative)
}

internal suspend fun LocalHost.deleteFile(named: String): FileItem {
    val record = requiredFileRecord(named)
    removeProfileFile(record.reference ?: record.path)
    OxLog.info("ProfileRepository.file", "operation" to "remove", "profile" to profileId)
    return record.file()
}

internal suspend fun LocalHost.readFileData(named: String): ByteArray {
    val record = requiredFileRecord(named)
    val result = runtime.command(buildJsonObject {
        put("action", "fileReadBinary")
        put("path", record.path)
    }) as? JsonObject ?: throw corrupt()
    val bytes = (result["base64"] as? JsonPrimitive)?.contentOrNull?.let { Base64.getDecoder().decode(it) } ?: throw corrupt()
    if (bytes.size.toLong() != record.size) throw corrupt()
    return bytes
}

private suspend fun LocalHost.fileRecord(named: String): DurableFileRecord? {
    val byPath = '/' in named
    val path = if (byPath) named.trim('/') else profileFileName(named)
    val result = runtime.command(buildJsonObject {
        put("action", "fileStat")
        put("path", path)
        put("byPath", byPath)
    }) as? JsonObject ?: throw corrupt()
    val value = result["file"] ?: throw corrupt()
    if (value is JsonNull) return null
    val record = recordJson.decodeFromJsonElement(DurableFileRecord.serializer(), value)
    val limit = if (record.binary) DurableFiles.STORED_BYTES else FileLimits.TEXT_BYTES.toLong()
    if (record.hidden == true || !(record.path == path || record.reference == path || record.aliases?.contains(path) == true) ||
        record.size !in 0..limit || !sha256Pattern.matches(record.sha256)
    ) {
        throw corrupt()
    }
    return record
}

private suspend fun LocalHost.requiredFileRecord(named: String): DurableFileRecord =
    fileRecord(named) ?: throw AgentRuntimeException(ai.openox.ox.platform.models.L10n.string("Deleted file: %@").replace("%@", named))

private fun fileText(data: ByteArray): String {
    if (data.size > FileLimits.TEXT_BYTES) throw FileError.TextTooLarge(data.size, FileLimits.TEXT_BYTES)
    return runCatching { Charsets.UTF_8.newDecoder().decode(java.nio.ByteBuffer.wrap(data)).toString() }.getOrElse { throw FileError.TextNotUTF8() }
}

private suspend fun LocalHost.availableFileName(suggested: String): String {
    val cleaned = FileStore.sanitizedFilename(suggested.replace("\\", " "))
    val collision = profileFiles("imports/").any { it.path.equals("imports/$cleaned", ignoreCase = true) }
    if (!collision && !cleaned.startsWith(".") && cleaned.toByteArray().size <= 240 && fileRecord(cleaned) == null) return cleaned
    return versionedFileName(cleaned)
}

private fun profileFileName(name: String): String {
    val normalized = FileStore.validatedFilename(name)
    if (normalized.startsWith(".") || '\\' in normalized || normalized.toByteArray().size > 240) throw FileError.InvalidFilename(name)
    return normalized
}

private fun versionedFileName(name: String): String {
    val dot = name.lastIndexOf('.').takeIf { it > 0 }
    val extension = dot?.let { name.substring(it + 1).take(32) }.orEmpty()
    var stem = (dot?.let { name.substring(0, it) } ?: name).take(80)
    if (stem.startsWith(".")) stem = "File"
    val version = "$stem-${UUID.randomUUID().toString().uppercase()}"
    return if (extension.isEmpty()) version else "$version.$extension"
}

private const val PAGE = 100

internal suspend fun LocalHost.copyFile(file: DurableProfileFile, destination: File) {
    val descriptor = buildJsonObject { put("op", "filesOpen"); put("path", file.path); put("size", file.size) }
    val token = (fileStore.perform(descriptor) as JsonPrimitive).content
    try {
        destination.outputStream().use { output ->
            var offset = 0L
            while (offset < file.size) {
                coroutineContext.ensureActive()
                val length = minOf(128 * 1024L, file.size - offset).toInt()
                val chunk = fileStore.perform(buildJsonObject { put("op", "read"); put("token", token); put("offset", offset); put("length", length) }) as JsonArray
                output.write(chunk.map { (it as JsonPrimitive).int.toByte() }.toByteArray())
                offset += length
            }
        }
        fileStore.perform(buildJsonObject { put("op", "verify"); put("token", token); put("sha256", file.sha256) })
    } finally { fileStore.perform(buildJsonObject { put("op", "release"); put("token", token) }) }
}

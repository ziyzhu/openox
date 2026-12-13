package ai.openox.ox.runtime.files

import ai.openox.ox.diagnostics.OxLog
import ai.openox.ox.runtime.LocalHost
import ai.openox.ox.runtime.LocalHost.Session
import ai.openox.ox.runtime.conversations.reference
import java.util.Base64
import java.util.UUID
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

internal suspend fun LocalHost.importAttachment(session: Session, fileName: String, data: ByteArray): String {
    val path = availablePath("conversations/${session.number}", fileName)
    runtime.command(buildJsonObject {
        put("action", "fileWriteBinary")
        put("reference", reference(session.number))
        put("path", path)
        put("base64", Base64.getEncoder().encodeToString(data))
    })
    OxLog.info("Conversation.importAttachment", "conversation" to session.number, "bytes" to data.size)
    return path
}

internal suspend fun LocalHost.availablePath(directory: String, name: String): String {
    val folder = "$directory/"
    val fileName = FileStore.sanitizedFilename(name.substringAfterLast('/'))
    suspend fun free(name: String): Boolean {
        val stat = runtime.command(buildJsonObject {
            put("action", "fileStat")
            put("path", folder + name)
            put("byPath", true)
        }) as? JsonObject
        return stat?.get("file") == null || stat["file"] is JsonNull
    }
    if (free(fileName)) return folder + fileName
    FileStore.numberedFilenames(fileName).firstOrNull { free(it) }?.let { return folder + it }
    return folder + FileStore.sanitizedFilename(UUID.randomUUID().toString().uppercase() + "-" + fileName)
}

internal fun java.io.InputStream.readLimitedBytes(limit: Int): ByteArray {
    val output = java.io.ByteArrayOutputStream()
    val buffer = ByteArray(128 * 1024)
    while (output.size() <= limit) {
        val count = read(buffer, 0, minOf(buffer.size, limit - output.size() + 1))
        if (count < 0) break
        output.write(buffer, 0, count)
    }
    return output.toByteArray()
}

/** Reads an opened package into memory, failing past [limit] bytes. */
internal fun android.content.Context.readPackage(uri: android.net.Uri, limit: Int, failure: (PackageReadFailure) -> Exception): ByteArray {
    val bytes = contentResolver.openInputStream(uri)?.use { it.readLimitedBytes(limit) } ?: throw failure(PackageReadFailure.Invalid)
    if (bytes.size > limit) throw failure(PackageReadFailure.TooLarge)
    return bytes
}

/** Streams an opened package to [destination], failing past [limit] bytes. */
internal fun android.content.Context.copyPackage(uri: android.net.Uri, limit: Long, destination: java.io.File, failure: (PackageReadFailure) -> Exception) {
    val input = contentResolver.openInputStream(uri) ?: throw failure(PackageReadFailure.Invalid)
    input.use { source ->
        destination.outputStream().use { output ->
            val buffer = ByteArray(128 * 1024)
            var total = 0L
            while (true) {
                val count = source.read(buffer)
                if (count < 0) break
                total += count
                if (total > limit) throw failure(PackageReadFailure.TooLarge)
                output.write(buffer, 0, count)
            }
        }
    }
}

internal enum class PackageReadFailure {
    Invalid, TooLarge;

    fun message(invalid: String, tooLarge: String) = if (this == Invalid) invalid else tooLarge
}

/** The opened document's display name, falling back to its last path segment. */
fun android.content.Context.documentName(uri: android.net.Uri): String =
    runCatching { contentResolver.query(uri, arrayOf(android.provider.OpenableColumns.DISPLAY_NAME), null, null, null)?.use { cursor -> if (cursor.moveToFirst()) cursor.getString(0) else null } }.getOrNull()
        ?: uri.lastPathSegment.orEmpty()

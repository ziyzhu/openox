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

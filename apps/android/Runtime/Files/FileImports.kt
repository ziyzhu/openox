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
    val path = attachmentPath(session.number, FileStore.sanitizedFilename(fileName.substringAfterLast('/')))
    runtime.command(buildJsonObject {
        put("action", "fileWriteBinary")
        put("reference", reference(session.number))
        put("path", path)
        put("base64", Base64.getEncoder().encodeToString(data))
    })
    OxLog.info("Conversation.importAttachment", "conversation" to session.number, "bytes" to data.size)
    return path
}

private suspend fun LocalHost.attachmentPath(conversation: Int, fileName: String): String {
    val folder = "conversations/$conversation/"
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

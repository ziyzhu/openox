package ai.openox.ox.runtime.rpc

import ai.openox.ox.android.remote.HostError
import ai.openox.ox.diagnostics.OxLog
import ai.openox.ox.runtime.LocalHost
import ai.openox.ox.runtime.LocalHost.Companion.INVALID_PARAMS
import ai.openox.ox.runtime.LocalHost.Session
import ai.openox.ox.runtime.conversations.blocks
import ai.openox.ox.runtime.conversations.load
import ai.openox.ox.runtime.conversations.session
import java.util.Base64
import java.util.UUID
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.put

internal class FileDownload(val id: String, val data: ByteArray, val conversation: Int, var offset: Int = 0)

internal suspend fun LocalHost.handleDownloadFile(params: JsonObject): JsonElement {
    fun text(key: String) = (params[key] as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull
    val path = text("path")
    val attachmentId = text("attachmentId")
    val transferId = text("transferId")
    val transfer = when {
        transferId != null && path == null && attachmentId == null && params["conversationId"] == null ->
            downloads.remove(transferId) ?: throw HostError.Rpc(INVALID_PARAMS, "File download is unavailable; start a new download")
        transferId == null && (path == null) != (attachmentId == null) -> {
            val session = session(params)
            load(session)
            val source = path?.takeIf { it.isNotEmpty() && it.length <= MAX_PATH }
                ?: attachment(session, attachmentId!!)
            val file = files.file(source) ?: throw HostError.Rpc(INVALID_PARAMS, "File not found: $source")
            if (file.length() > MAX_BYTES) throw HostError.Rpc(INVALID_PARAMS, "File exceeds the 32 MiB download limit")
            val data = withContext(Dispatchers.IO) { file.readBytes() }
            OxLog.info("fileDownload.start", "conversation" to session.number, "bytes" to data.size)
            FileDownload(UUID.randomUUID().toString().uppercase(), data, session.number)
        }
        else -> throw HostError.Rpc(INVALID_PARAMS, "Pass exactly one file path, attachment ID, or transfer ID")
    }
    val start = transfer.offset
    val end = minOf(start + CHUNK_BYTES, transfer.data.size)
    if (end < transfer.data.size) {
        transfer.offset = end
        downloads[transfer.id] = transfer
    } else {
        OxLog.info("fileDownload.complete", "conversation" to transfer.conversation, "bytes" to end)
    }
    return buildJsonObject {
        put("transferId", transfer.id)
        put("offset", start)
        put("size", transfer.data.size)
        put("data", Base64.getEncoder().encodeToString(transfer.data.copyOfRange(start, end)))
    }
}

private fun LocalHost.attachment(session: LocalHost.Session, id: String): String {
    val attached = blocks(session).filterIsInstance<JsonObject>().flatMap { block ->
        ((block["kind"] as? JsonObject)?.get("attachments") as? JsonArray).orEmpty().filterIsInstance<JsonObject>()
    }.firstOrNull { (it["fileName"] as? JsonPrimitive)?.contentOrNull == id }
        ?: throw HostError.Rpc(INVALID_PARAMS, "Attachment not found in this conversation")
    return (attached["virtualPath"] as? JsonPrimitive)?.contentOrNull?.trimStart('/') ?: throw HostError.Rpc(INVALID_PARAMS, "Attachment not found in this conversation")
}

private const val CHUNK_BYTES = 512 * 1024
private const val MAX_BYTES = 32L * 1024 * 1024
private const val MAX_PATH = 16_384

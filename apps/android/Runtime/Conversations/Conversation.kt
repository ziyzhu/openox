package ai.openox.ox.runtime.conversations

import kotlinx.serialization.json.JsonNull
import ai.openox.ox.android.remote.HostError
import ai.openox.ox.diagnostics.OxLog
import ai.openox.ox.runtime.LocalHost
import ai.openox.ox.runtime.LocalHost.Companion.INVALID_PARAMS
import ai.openox.ox.runtime.LocalHost.Companion.SETTLE_POLL_MS
import ai.openox.ox.runtime.LocalHost.Companion.TITLE_LENGTH
import ai.openox.ox.runtime.LocalHost.Ending
import ai.openox.ox.runtime.LocalHost.Queued
import ai.openox.ox.runtime.LocalHost.Run
import ai.openox.ox.runtime.LocalHost.Session
import ai.openox.ox.runtime.agent.configuration
import android.content.Context
import java.util.UUID
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.add
import kotlinx.serialization.json.addJsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonArray

internal suspend fun LocalHost.settle(queued: JsonObject): JsonElement {
    val id = queued.text("conversationId") ?: return queued
    while (true) {
        val outcome = withContext(serial) {
            val session = sessions[number(id) ?: return@withContext null] ?: return@withContext null
            when {
                session.prompt != null -> buildJsonObject {
                    put("conversationId", id)
                    put("outcome", "needsAttention")
                }
                session.running || session.queue.isNotEmpty() -> null
                else -> buildJsonObject {
                    put("conversationId", id)
                    when (val ending = session.ending) {
                        Ending.Stopped -> put("outcome", "cancelled")
                        is Ending.Failed -> {
                            put("outcome", "failed")
                            put("error", ending.message)
                        }
                        null -> {
                            put("outcome", "completed")
                            put("text", session.messages.lastOrNull { it.text("role") == "assistant" }.text())
                        }
                    }
                }
            }
        }
        if (outcome != null) return outcome
        delay(SETTLE_POLL_MS)
    }
}

internal suspend fun LocalHost.send(session: Session, params: JsonObject): JsonElement {
    val argument = params.text("text").orEmpty()
    val uploads = (params["attachments"] as? JsonArray).orEmpty().map { it as? JsonObject ?: throw HostError.Rpc(INVALID_PARAMS, "invalid attachment") }
    if (uploads.size > MAX_ATTACHMENTS) throw HostError.Rpc(INVALID_PARAMS, "Attach at most $MAX_ATTACHMENTS files")
    val skill = params.text("skill")?.let { name -> skills.all.firstOrNull { it.name == name } ?: throw HostError.Rpc(INVALID_PARAMS, "unknown skill: $name") }
    val text = skill?.let { if (argument.isEmpty()) it.instructions else "${it.instructions}\n\n$argument" } ?: argument
    if (text.isBlank() && uploads.isEmpty()) throw HostError.Rpc(INVALID_PARAMS, "provide a message")
    load(session)
    val attached = uploads.map { upload ->
        val name = upload.text("name")?.takeIf { it.isNotBlank() && it.length <= 240 } ?: throw HostError.Rpc(INVALID_PARAMS, "invalid attachment name")
        val bytes = runCatching { java.util.Base64.getDecoder().decode(upload.text("data").orEmpty()) }.getOrElse { throw HostError.Rpc(INVALID_PARAMS, "invalid attachment data") }
        if (bytes.size > MAX_ATTACHMENT_BYTES) throw HostError.Rpc(INVALID_PARAMS, "Attachments must be 32 MiB or smaller")
        attach(session, name, bytes)
    }
    if (session.running) {
        session.queue += Queued(UUID.randomUUID().toString().uppercase(), text, attached)
    } else {
        start(session, text, attached)
    }
    OxLog.info("localHost.send", "conversation" to session.number, "chars" to text.length, "attachments" to attached.size, "skill" to skill?.name, "queued" to session.queue.size)
    return buildJsonObject {
        put("conversationId", identifier(session.number))
        put("outcome", "queued")
    }
}

internal suspend fun LocalHost.start(session: Session, text: String?, attachments: List<String> = emptyList()) {
    session.ending = null
    session.followIntents = emptyList()
    session.interrupted = null
    session.streamed = null
    val title = text?.lineSequence()?.firstOrNull()?.takeIf { it.isNotBlank() } ?: attachments.firstOrNull()?.substringAfterLast('/')
    if (session.messages.isEmpty() && !session.titled && title != null) save(session) { put("title", title.take(TITLE_LENGTH)) }
    session.run = Run.Active(scope.launch { run(session, text, attachments) })
}

internal suspend fun LocalHost.run(session: Session, text: String?, attachments: List<String> = emptyList()) {
    if (session.remoteAgent != null) return runRemote(session, text, attachments)
    val started = System.nanoTime()
    var outcome = "failed"
    try {
        runtime.command(buildJsonObject {
            put("action", "attach")
            put("conversationID", session.number)
            put("config", configuration(session.choice, catalog.await()))
        })
        val result = runtime.command(buildJsonObject {
            put("action", if (text == null) "continue" else "run")
            put("conversationID", session.number)
            put("requestID", UUID.randomUUID().toString())
            put("turnState", turnState(session.number, catalog.await()))
            if (text != null) putJsonArray("content") {
                addJsonObject {
                    put("type", "text")
                    put("text", text)
                }
                attachments.forEach { path ->
                    addJsonObject {
                        put("type", "text")
                        put("text", "[Attachment: /$path]")
                    }
                }
            }
        }) as JsonObject
        val receipt = result["receipt"] as? JsonObject
        session.messages = conversational(result["messages"])
        outcome = receipt?.text("status") ?: "unknown"
        session.ending = when {
            outcome == "done" -> null
            receipt?.text("reason") == "aborted" -> Ending.Stopped
            else -> Ending.Failed(receipt?.text("detail") ?: session.messages.lastOrNull()?.text("errorMessage") ?: "The reply did not finish")
        }
    } catch (error: CancellationException) {
        throw error
    } catch (error: Exception) {
        session.ending = Ending.Failed(error.message?.lineSequence()?.firstOrNull() ?: "The reply failed")
    } finally {
        session.interrupted = (session.live ?: session.streamed)?.takeIf { session.ending is Ending.Stopped && it.text().isNotEmpty() }
        session.live = null
        session.run = Run.Idle
        settleModelSelectionChange(session, succeeded = session.ending == null)
        OxLog.info("localHost.run.finished", "conversation" to session.number, "outcome" to outcome, "durationMs" to (System.nanoTime() - started) / 1_000_000)
    }
    val next = session.queue.firstOrNull() ?: return
    if (session.ending != null) return
    session.queue = session.queue.drop(1)
    start(session, next.text, next.attachments)
}

internal suspend fun LocalHost.stop(session: Session): JsonElement {
    val running = session.running
    if (running && session.remoteAgent != null) {
        session.queue = emptyList()
        stopRemote(session)
    } else if (running) {
        session.queue = emptyList()
        runtime.command(buildJsonObject {
            put("action", "abort")
            put("conversationID", session.number)
        })
    }
    OxLog.info("localHost.stop", "conversation" to session.number, "wasRunning" to running)
    return buildJsonObject {
        put("conversationId", identifier(session.number))
        put("wasRunning", running)
    }
}

private const val MAX_ATTACHMENTS = 10
private const val MAX_ATTACHMENT_BYTES = 32 * 1024 * 1024

internal suspend fun LocalHost.attach(session: Session, name: String, bytes: ByteArray): String {
    val clean = name.substringAfterLast('/').replace(Regex("[\\u0000-\\u001f:*?\"<>|\\\\]"), "_").trim().trimStart('.').ifEmpty { "Attachment" }.take(240)
    val folder = "conversations/${session.number}"
    val stem = clean.substringBeforeLast('.', clean)
    val extension = clean.substringAfterLast('.', "").let { if (it.isEmpty() || it == clean) "" else ".$it" }
    val path = generateSequence(1) { it + 1 }.map { index -> "$folder/${if (index == 1) clean else "$stem $index$extension"}" }.first { candidate ->
        val stat = runtime.command(buildJsonObject {
            put("action", "fileStat")
            put("path", candidate)
            put("byPath", true)
        }) as? JsonObject
        stat?.get("file") == null || stat["file"] is JsonNull
    }
    runtime.command(buildJsonObject {
        put("action", "fileWriteBinary")
        put("reference", reference(session.number))
        put("path", path)
        put("base64", java.util.Base64.getEncoder().encodeToString(bytes))
    })
    return path
}

/** Saves [bytes] as a conversation file when [filename] is set, otherwise sends an image to the running execution's result. */
internal suspend fun LocalHost.exportFile(conversation: Int, filename: String?, mimeType: String, bytes: ByteArray): String? {
    if (filename != null) {
        if ('/' in filename || '\\' in filename || filename.startsWith(".")) throw ai.openox.ox.runtime.vm.OxFunctionError("invalid_arguments", "filename must be a basename, never a path")
        return attach(sessions.getOrPut(conversation) { Session(conversation) }, filename, bytes).substringAfterLast('/')
    }
    if (!mimeType.startsWith("image/")) {
        throw ai.openox.ox.runtime.vm.OxFunctionError("unsupported_attachment", "PDF attachments are not available to models on this device yet; pass filename to save the PDF instead")
    }
    tools.await().attachImage(conversation, mimeType, bytes)
    return null
}

/** Reads a Profile, conversation or granted-folder file for media functions, with its MIME type from the extension. */
internal suspend fun LocalHost.fileMedia(conversation: Int, path: String): Triple<String, String, ByteArray> {
    val name = path.substringAfterLast('/')
    val bytes = if (path.startsWith("mounts/")) {
        try {
            files.mountedBytes(path).second
        } catch (error: Exception) {
            throw ai.openox.ox.runtime.vm.OxFunctionError("not_found", error.message ?: "File not found: $path")
        }
    } else {
        val resolved = path.trimStart('/')
        val read = try {
            runtime.command(buildJsonObject {
                put("action", "fileRead")
                put("path", resolved)
            }) as? JsonObject
        } catch (error: Exception) {
            ai.openox.ox.diagnostics.OxLog.warning("fileMedia.read.failed", "path" to resolved, "message" to error.message?.take(200))
            throw ai.openox.ox.runtime.vm.OxFunctionError("not_found", "File not found: $path")
        }
        (read?.get("base64") as? JsonPrimitive)?.contentOrNull?.let { java.util.Base64.getDecoder().decode(it) }
            ?: (read?.get("content") as? JsonPrimitive)?.contentOrNull?.toByteArray()
            ?: throw ai.openox.ox.runtime.vm.OxFunctionError("not_found", "File not found: $path")
    }
    if (bytes.size > 32 * 1024 * 1024) throw ai.openox.ox.runtime.vm.OxFunctionError("too_large", "File exceeds the 32 MiB limit")
    val mimeType = android.webkit.MimeTypeMap.getSingleton().getMimeTypeFromExtension(name.substringAfterLast('.', "").lowercase()) ?: "application/octet-stream"
    return Triple(name, mimeType, bytes)
}

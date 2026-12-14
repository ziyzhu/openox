package ai.openox.ox.runtime.services.web

import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonPrimitive

/** Stages files on a website page as window.__oxWebsiteFiles in 256 KiB chunks, as iOS WebsiteAttachmentTransfer. */
object WebsiteAttachmentTransfer {
    private const val CHUNK = 256 * 1024

    suspend fun stage(attachments: List<WebsiteAttachment>, evaluate: suspend (String) -> JsonElement) {
        evaluate("window.__oxWebsiteFiles = []; return true;")
        for (attachment in attachments) {
            evaluate("window.__oxWebsiteChunks = []; return true;")
            var offset = 0
            while (offset < attachment.data.size) {
                kotlinx.coroutines.currentCoroutineContext().ensureActive()
                val chunk = java.util.Base64.getEncoder().encodeToString(attachment.data.copyOfRange(offset, minOf(offset + CHUNK, attachment.data.size)))
                evaluate("const chunk = ${JsonPrimitive(chunk)}; window.__oxWebsiteChunks.push(Uint8Array.from(atob(chunk), value => value.charCodeAt(0))); return true;")
                offset += CHUNK
            }
            evaluate(
                "const name = ${JsonPrimitive(attachment.name)}; const mimeType = ${JsonPrimitive(attachment.mimeType)}; " +
                    "window.__oxWebsiteFiles.push(new File(window.__oxWebsiteChunks, name, {type: mimeType})); delete window.__oxWebsiteChunks; return true;",
            )
        }
    }

    private fun kotlin.coroutines.CoroutineContext.ensureActive() = this[kotlinx.coroutines.Job]?.let { if (!it.isActive) throw kotlinx.coroutines.CancellationException() }
}

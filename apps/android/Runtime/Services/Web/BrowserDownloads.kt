package ai.openox.ox.runtime.services.web

import ai.openox.ox.diagnostics.OxLog
import android.content.Context
import android.util.Base64
import android.webkit.CookieManager
import android.webkit.URLUtil
import java.io.File
import java.io.IOException
import java.net.URLDecoder
import java.util.UUID
import kotlin.coroutines.cancellation.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import okhttp3.OkHttpClient
import okhttp3.Request as HttpRequest

class BrowserDownloads internal constructor(application: Context, private val scope: CoroutineScope) {
    enum class Preparation(val rawValue: String) { Ready("ready"), NoConversation("noConversation"), Unsupported("unsupported") }

    sealed interface Report {
        class Started(val id: String, val suggestedFilename: String, val url: String?) : Report
        class Saved(val id: String, val file: String, val bytes: Int) : Report
        class Failed(val id: String, val suggestedFilename: String, val reason: String) : Report
        class Cancelled(val id: String, val suggestedFilename: String) : Report
    }

    class Request(val url: String, val userAgent: String?, val contentDisposition: String?, val mimeType: String?, val contentLength: Long)

    class Item internal constructor(val id: String, val name: String, val progress: StateFlow<Float?>, internal val job: Job)

    private class Owner(val page: String, val conversation: Int, val report: (Report) -> Unit)

    var publish: (suspend (conversation: Int, fileName: String, mimeType: String, bytes: ByteArray) -> String?)? = null
    private val owners = HashMap<String, Owner>()
    private val items = MutableStateFlow<Map<String, List<Item>>>(emptyMap())
    private val http by lazy { OkHttpClient() }
    private val stagingRoot = File(application.cacheDir, "BrowserDownloads").also {
        if (it.exists() && it.deleteRecursively()) OxLog.info("BrowserDownloads.staging", "outcome" to "cleared-leftovers")
    }

    val activity: StateFlow<Map<String, List<Item>>> = items

    fun prepare(page: BrowserSession, report: (Report) -> Unit): Preparation {
        if (publish == null) return Preparation.Unsupported
        owners[page.id] = Owner(page.id, page.scopeID, report)
        return Preparation.Ready
    }

    fun start(page: BrowserSession, request: Request, cookies: CookieManager) {
        val owner = owners[page.id] ?: return
        val id = UUID.randomUUID().toString()
        val name = sanitizedFilename(URLUtil.guessFileName(request.url, request.contentDisposition, request.mimeType))
        val mimeType = request.mimeType?.takeIf(String::isNotBlank) ?: "application/octet-stream"
        val progress = MutableStateFlow<Float?>(null)
        val directory = File(stagingRoot, id)
        val job = scope.launch(start = kotlinx.coroutines.CoroutineStart.LAZY) {
            owner.report(Report.Started(id, name, request.url))
            OxLog.info("BrowserDownloads.started", "id" to id.take(8), "host" to request.url.toHostOrPlaceholder(), "mime" to mimeType, "expectedBytes" to request.contentLength)
            val started = System.currentTimeMillis()
            try {
                val file = File(directory, name)
                withContext(Dispatchers.IO) {
                    directory.mkdirs()
                    fetch(request, file, cookies, progress)
                }
                val bytes = withContext(Dispatchers.IO) { file.readBytes() }
                val saved = publish?.invoke(owner.conversation, name, mimeType, bytes) ?: throw IOException("The conversation is no longer open.")
                OxLog.info("BrowserDownloads.saved", "id" to id.take(8), "conversation" to owner.conversation, "bytes" to bytes.size, "ms" to System.currentTimeMillis() - started)
                owner.report(Report.Saved(id, saved.substringAfterLast('/'), bytes.size))
            } catch (error: CancellationException) {
                OxLog.info("BrowserDownloads.cancelled", "id" to id.take(8))
                withContext(NonCancellable) { owner.report(Report.Cancelled(id, name)) }
                throw error
            } catch (error: Exception) {
                OxLog.error("BrowserDownloads.failed", error, "id" to id.take(8))
                owner.report(Report.Failed(id, name, error.message ?: "Download failed"))
            } finally {
                withContext(NonCancellable + Dispatchers.IO) { directory.deleteRecursively() }
                items.update { current -> current.mapValues { (_, list) -> list.filterNot { it.id == id } }.filterValues(List<Item>::isNotEmpty) }
            }
        }
        items.update { it + (page.id to it[page.id].orEmpty() + Item(id, name, progress, job)) }
        job.start()
    }

    fun cancel(item: Item) {
        OxLog.info("BrowserDownloads.cancel", "id" to item.id.take(8))
        item.job.cancel()
    }

    private suspend fun fetch(request: Request, file: File, cookies: CookieManager, progress: MutableStateFlow<Float?>) {
        when (request.url.substringBefore(':').lowercase()) {
            "data" -> file.writeBytes(decodeData(request.url))
            "https", "http" -> {
                if (!BrowserNavigation.resolvesServiceNavigation(request.url)) throw IOException("Browser blocked a download from a private-network, unresolvable, or unsupported destination")
                val builder = HttpRequest.Builder().url(request.url)
                request.userAgent?.let { builder.header("User-Agent", it) }
                cookies.getCookie(request.url)?.let { builder.header("Cookie", it) }
                http.newCall(builder.build()).execute().use { response ->
                    if (!response.isSuccessful) throw IOException("The server responded with status ${response.code}")
                    val body = response.body
                    val total = body.contentLength().takeIf { it > 0 }
                    body.byteStream().use { input ->
                        file.outputStream().use { output ->
                            val buffer = ByteArray(64 * 1024)
                            var written = 0L
                            while (true) {
                                kotlin.coroutines.coroutineContext.ensureActive()
                                val read = input.read(buffer)
                                if (read < 0) break
                                output.write(buffer, 0, read)
                                written += read
                                progress.value = total?.let { written.toFloat() / it }
                            }
                        }
                    }
                }
            }
            else -> throw IOException("Downloads are unavailable in this browser.")
        }
    }

    private fun decodeData(url: String): ByteArray {
        val header = url.substringAfter(':').substringBefore(',')
        val payload = url.substringAfter(',')
        return if (header.endsWith(";base64")) Base64.decode(payload, Base64.DEFAULT) else URLDecoder.decode(payload, "UTF-8").toByteArray()
    }

    private fun sanitizedFilename(name: String): String =
        name.replace(Regex("[/\\\\:*?\"<>|\\p{Cntrl}]"), "_").trim().trimStart('.').ifEmpty { "download" }.take(255)
}

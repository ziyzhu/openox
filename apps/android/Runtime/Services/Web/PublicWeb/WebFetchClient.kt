package ai.openox.ox.runtime.services.web.publicweb

import ai.openox.ox.diagnostics.OxLog
import ai.openox.ox.runtime.vm.OxFunctionError
import java.io.IOException
import java.net.InetAddress
import java.net.UnknownHostException
import java.util.concurrent.TimeUnit
import kotlin.coroutines.resume
import kotlin.coroutines.resumeWithException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonObject
import okhttp3.Call
import okhttp3.Callback
import okhttp3.CookieJar
import okhttp3.Dns
import okhttp3.HttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okio.Buffer

object PublicAddress {
    fun allows(address: InetAddress): Boolean {
        val bytes = address.address
        val uniqueLocal = bytes.size == 16 && (bytes[0].toInt() and 0xFE) == 0xFC
        val sharedRange = bytes.size == 4 && bytes[0].toInt() == 100 && (bytes[1].toInt() and 0xC0) == 64
        return !(address.isLoopbackAddress || address.isSiteLocalAddress || address.isLinkLocalAddress || address.isAnyLocalAddress || address.isMulticastAddress || uniqueLocal || sharedRange)
    }

    suspend fun require(host: String) = withContext(Dispatchers.IO) {
        if (InetAddress.getAllByName(host).any { !allows(it) }) throw UnknownHostException("$host is not a public address")
    }

    suspend fun resolvesTailscaleHost(url: HttpUrl): Boolean {
        if (!isTailscaleName(url)) return false
        val addresses = withContext(Dispatchers.IO) { runCatching { InetAddress.getAllByName(url.host).toList() }.getOrDefault(emptyList()) }
        return addresses.isNotEmpty() && addresses.all(::isTailscale)
    }

    private fun isTailscale(address: InetAddress): Boolean {
        val bytes = address.address.map { it.toInt() and 0xFF }
        return if (bytes.size == 4) bytes[0] == 100 && bytes[1] in 64..127 else bytes.take(6) == listOf(0xfd, 0x7a, 0x11, 0x5c, 0xa1, 0xe0)
    }

    private fun isTailscaleName(url: HttpUrl): Boolean = url.isHttps && url.host.lowercase().trimEnd('.').endsWith(".ts.net")
}

class WebFetch(http: OkHttpClient, private val extractionBundle: () -> String) {
    private val client = http.newBuilder()
        .dns { host -> Dns.SYSTEM.lookup(host).onEach { if (!PublicAddress.allows(it)) throw UnknownHostException("$host is not a public address") } }
        .cookieJar(CookieJar.NO_COOKIES)
        .followRedirects(false)
        .followSslRedirects(false)
        .callTimeout(30, TimeUnit.SECONDS)
        .build()

    suspend fun fetch(arguments: JsonObject): JsonElement {
        val address = (arguments["url"] as? JsonPrimitive)?.contentOrNull?.toHttpUrlOrNull()
            ?: throw OxFunctionError("invalid_arguments", "Provide an absolute public HTTP or HTTPS URL")
        val limit = ((arguments["options"] as? JsonObject)?.get("maxBytes") as? JsonPrimitive)?.intOrNull?.coerceIn(1, MAX_BODY_BYTES) ?: DEFAULT_TEXT_BYTES
        val started = System.nanoTime()
        var hops = 0
        var response = request(address)
        while (response.isRedirect) {
            val next = response.header("Location")?.let { response.request.url.resolve(it) }
            response.close()
            hops += 1
            if (next == null || hops > MAX_REDIRECTS) throw OxFunctionError("fetch_failed", "Could not fetch ${address.host}: too many redirects")
            response = request(next)
        }
        val redirected = hops > 0
        return withContext(Dispatchers.IO) {
            response.use {
                val type = response.header("Content-Type").orEmpty().substringBefore(';').trim().lowercase()
                val kind = kind(type)
                val body = Buffer()
                val complete = try {
                    if (kind in READABLE) {
                        val source = response.body.source()
                        var more = true
                        while (more && body.size <= MAX_BODY_BYTES) more = source.read(body, 64 * 1024) != -1L
                        body.size <= MAX_BODY_BYTES
                    } else true
                } catch (error: IOException) {
                    throw OxFunctionError("fetch_failed", "Could not read ${address.host}: ${error.message ?: error.javaClass.simpleName}")
                }
                val bytes = if (kind in READABLE) body.size else response.body.contentLength().coerceAtLeast(0)
                val raw = if (kind in READABLE) body.readUtf8(minOf(body.size, MAX_BODY_BYTES.toLong())) else null
                val feed = if (raw != null && complete) {
                    WebFeed.parse(raw, response.request.url.toString(), ((arguments["options"] as? JsonObject)?.get("maxBytes") as? JsonPrimitive)?.intOrNull?.coerceIn(1, MAX_BODY_BYTES) ?: FEED_BYTES)
                } else null
                val readable = when {
                    raw == null || feed != null -> null
                    kind == "html" && complete -> markdown(raw, response.request.url.toString()) ?: raw
                    else -> raw
                }
                val text = readable?.let { clipped(it, limit) }
                OxLog.info(
                    "web.fetch", "host" to address.host, "status" to response.code, "kind" to kind, "bytes" to bytes,
                    "durationMs" to (System.nanoTime() - started) / 1_000_000,
                )
                buildJsonObject {
                    put("ok", response.isSuccessful)
                    put("status", response.code)
                    put("statusText", response.message)
                    put("url", response.request.url.toString())
                    put("redirected", redirected)
                    putJsonObject("headers") {
                        response.headers.names().filterNot { it.lowercase() in PRIVATE_HEADERS }.forEach { name -> put(name.lowercase(), response.headers.values(name).joinToString(", ")) }
                    }
                    put("kind", if (feed != null) "feed" else kind)
                    feed?.let { put("feed", it.value) }
                    put("filename", response.request.url.pathSegments.lastOrNull { it.isNotEmpty() } ?: response.request.url.host)
                    put("bytes", bytes)
                    put("text", text)
                    put("truncated", feed?.truncated ?: (!complete || (readable != null && text != readable)))
                    put("attached", false)
                    put("unsupported", if (feed != null) null else when (kind) {
                        "pdf" -> "PDF text extraction is not available on this device yet."
                        "image", "file" -> "Only metadata is available for this file type on this device."
                        else -> null
                    })
                }
            }
        }
    }

    /** Downloads a public resource's bytes with the same credential-free policy as [fetch], for ox.fs.attach. */
    suspend fun download(url: String, maximum: Int): Triple<String, String, ByteArray> {
        val address = url.toHttpUrlOrNull() ?: throw OxFunctionError("invalid_arguments", "Provide an absolute public HTTP or HTTPS URL")
        var hops = 0
        var response = request(address)
        while (response.isRedirect) {
            val next = response.header("Location")?.let { response.request.url.resolve(it) }
            response.close()
            hops += 1
            if (next == null || hops > MAX_REDIRECTS) throw OxFunctionError("fetch_failed", "Could not fetch ${address.host}: too many redirects")
            response = request(next)
        }
        return withContext(Dispatchers.IO) {
            response.use {
                if (!response.isSuccessful) throw OxFunctionError("fetch_failed", "ox.fs.attach: HTTP ${response.code}")
                val type = response.header("Content-Type").orEmpty().substringBefore(';').trim().lowercase().ifEmpty { "application/octet-stream" }
                val body = Buffer()
                val source = response.body.source()
                var more = true
                while (more && body.size <= maximum) more = source.read(body, 64 * 1024) != -1L
                if (body.size > maximum) throw OxFunctionError("too_large", "The resource exceeds the ${maximum / (1024 * 1024)} MiB attachment limit")
                Triple(response.request.url.pathSegments.lastOrNull { it.isNotEmpty() } ?: response.request.url.host, type, body.readByteArray())
            }
        }
    }

    private suspend fun request(address: HttpUrl): Response {
        try {
            if (LITERAL.matches(address.host)) PublicAddress.require(address.host)
            val call = client.newCall(Request.Builder().url(address).header("Accept", ACCEPT).header("User-Agent", USER_AGENT).build())
            return suspendCancellableCoroutine { continuation ->
                continuation.invokeOnCancellation { call.cancel() }
                call.enqueue(object : Callback {
                    override fun onFailure(call: Call, e: IOException) = continuation.resumeWithException(e)
                    override fun onResponse(call: Call, response: Response) = continuation.resume(response)
                })
            }
        } catch (error: IOException) {
            throw OxFunctionError("fetch_failed", "Could not fetch ${address.host}: ${error.message ?: error.javaClass.simpleName}")
        }
    }

    private suspend fun markdown(html: String, url: String): String? = Defuddle.markdown(html, url, extractionBundle)

    private fun clipped(text: String, limit: Int): String {
        val bytes = text.toByteArray()
        if (bytes.size <= limit) return text
        var end = limit
        while (end > 0 && bytes[end].toInt() and 0xC0 == 0x80) end--
        return String(bytes, 0, end)
    }

    private fun kind(type: String): String = when {
        type == "text/html" || type == "application/xhtml+xml" -> "html"
        type == "application/pdf" -> "pdf"
        type.startsWith("image/") -> "image"
        type.startsWith("text/") || type in TEXT_TYPES || type.endsWith("+json") || type.endsWith("+xml") -> "text"
        else -> "file"
    }

    private companion object {
        const val MAX_BODY_BYTES = 8 * 1024 * 1024
        const val MAX_REDIRECTS = 5
        val PRIVATE_HEADERS = setOf("set-cookie", "set-cookie2")
        val LITERAL = Regex("""[0-9.]+|.*:.*""")
        const val DEFAULT_TEXT_BYTES = 256 * 1024
        const val FEED_BYTES = 65_536
        const val ACCEPT = "text/html,application/xhtml+xml,application/json,text/plain,*/*;q=0.8"
        const val USER_AGENT = "Mozilla/5.0 (Linux; Android) Ox"
        val READABLE = setOf("html", "text")
        val TEXT_TYPES = setOf("application/json", "application/xml", "application/javascript", "application/x-ndjson", "application/rss+xml", "application/atom+xml")

    }
}

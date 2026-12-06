package ai.openox.ox.runtime.services.mcp

import ai.openox.ox.diagnostics.LogPrivacy
import ai.openox.ox.diagnostics.OxLog
import java.io.IOException
import java.security.MessageDigest
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger
import kotlin.coroutines.resume
import kotlin.coroutines.resumeWithException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.launch
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeout
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonObject
import okhttp3.Call
import okhttp3.Callback
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.Response

enum class RemoteMCPTransport(val raw: String) {
    StreamableHttp("streamable-http"), Sse("sse");

    companion object {
        fun of(raw: String?) = entries.firstOrNull { it.raw == raw }
    }
}

data class RemoteMCPTool(val name: String, val title: String, val description: String?, val inputSchema: JsonObject, val outputSchema: JsonElement?)

data class RemoteMCPFileCapabilities(val resources: Boolean, val skills: Boolean, val skillDirectories: Boolean) {
    val isEmpty: Boolean get() = !resources && !skills

    companion object {
        fun of(capabilities: JsonObject): RemoteMCPFileCapabilities {
            val skills = ((capabilities["extensions"] as? JsonObject)?.get("io.modelcontextprotocol/skills")) as? JsonObject
            return RemoteMCPFileCapabilities(capabilities["resources"] is JsonObject, skills != null, (skills?.get("directoryRead") as? JsonPrimitive)?.booleanOrNull == true)
        }
    }
}

data class RemoteMCPDescriptor(
    val id: String,
    val endpoint: String,
    val transport: RemoteMCPTransport,
    val name: String,
    val version: String?,
    val instructions: String?,
    val tools: List<RemoteMCPTool>,
    val files: RemoteMCPFileCapabilities,
) {
    companion object {
        fun serviceId(endpoint: String) = "mcp." + MessageDigest.getInstance("SHA-256").digest(endpoint.toByteArray()).joinToString("") { "%02x".format(it) }.take(16)
    }
}

data class RemoteMCPFile(val data: ByteArray, val suggestedFilename: String, val mimeType: String)

data class RemoteMCPToolResult(val value: JsonElement, val files: List<RemoteMCPFile>)

class RemoteMCPError(message: String, val status: Int? = null, val authorization: RemoteMCPAuthorizationChallenge? = null, val sessionExpired: Boolean = false) : Exception(message) {
    companion object {
        fun authorizationRequired(header: String?) = RemoteMCPError("This MCP server requires authentication.", authorization = RemoteMCPAuthorizationChallenge(header))
        fun http(status: Int) = RemoteMCPError("The MCP server returned HTTP $status.", status = status)
        val invalidResponse get() = RemoteMCPError("The MCP server returned an invalid response.")
        val tooLarge get() = RemoteMCPError("The MCP response exceeded the 4 MiB limit.")
    }
}

/** A JSON-RPC MCP client over Streamable HTTP with legacy SSE fallback, as iOS RemoteMCPClient. */
class RemoteMCPClient(private val endpoint: String, private var transport: RemoteMCPTransport?, private var accessToken: String?, http: OkHttpClient) {
    private val client = http.newBuilder().followRedirects(false).followSslRedirects(false).cookieJar(okhttp3.CookieJar.NO_COOKIES)
        .readTimeout(30, TimeUnit.SECONDS).callTimeout(60, TimeUnit.SECONDS).build()
    private val streaming = client.newBuilder().readTimeout(0, TimeUnit.SECONDS).callTimeout(0, TimeUnit.SECONDS).build()
    private val ids = AtomicInteger(1)
    @Volatile private var protocolVersion: String? = null
    @Volatile private var sessionId: String? = null
    @Volatile private var legacyMessageEndpoint: String? = null
    @Volatile private var legacyError: Throwable? = null
    private var legacyEndpoint: CompletableDeferred<String>? = null
    private val pending = ConcurrentHashMap<Int, CompletableDeferred<JsonElement>>()
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private var legacyStream: Job? = null
    private var legacyCall: Call? = null
    private var notifications: Job? = null
    private var toolsChanged: (suspend () -> Unit)? = null

    suspend fun connect(): RemoteMCPDescriptor {
        if (protocolVersion != null) throw RemoteMCPError("MCP protocol error: connection is already active")
        try {
            val result = request("initialize", buildJsonObject {
                put("protocolVersion", REQUESTED_VERSION)
                putJsonObject("capabilities") {}
                putJsonObject("clientInfo") {
                    put("name", "Ox")
                    put("version", "1")
                }
            }) as? JsonObject ?: throw RemoteMCPError.invalidResponse
            val version = result.text("protocolVersion") ?: throw RemoteMCPError.invalidResponse
            val serverInfo = result["serverInfo"] as? JsonObject ?: throw RemoteMCPError.invalidResponse
            val serverName = serverInfo.text("name")?.takeIf { it.isNotEmpty() } ?: throw RemoteMCPError.invalidResponse
            if (version !in SUPPORTED_VERSIONS) {
                throw RemoteMCPError("Ox supports MCP protocol versions 2024-11-05, 2025-03-26, 2025-06-18, and 2025-11-25; the server selected $version.")
            }
            val capabilities = result["capabilities"] as? JsonObject ?: JsonObject(emptyMap())
            val files = RemoteMCPFileCapabilities.of(capabilities)
            val hasTools = capabilities["tools"] is JsonObject
            if (!hasTools && files.isEmpty) throw RemoteMCPError("This MCP server does not declare the required tools, resources, or skills capability.")
            protocolVersion = version
            notify("notifications/initialized", JsonObject(emptyMap()))
            val tools = if (hasTools) listTools() else emptyList()
            return RemoteMCPDescriptor(
                RemoteMCPDescriptor.serviceId(endpoint), endpoint, transport ?: throw RemoteMCPError("MCP protocol error: transport was not selected"),
                serverName, serverInfo.text("version"), result.text("instructions"), tools, files,
            )
        } catch (error: Throwable) {
            disconnect()
            throw error
        }
    }

    suspend fun callTool(name: String, arguments: JsonElement): RemoteMCPToolResult {
        if (protocolVersion == null) throw RemoteMCPError("MCP protocol error: connection is not ready")
        val result = request("tools/call", buildJsonObject {
            put("name", name)
            put("arguments", arguments)
        }) as? JsonObject ?: throw RemoteMCPError.invalidResponse
        if ((result["isError"] as? JsonPrimitive)?.booleanOrNull == true) throw RemoteMCPError(contentText(result["content"]) ?: "The MCP tool reported an error.")
        val raw = result["structuredContent"] ?: result["content"] ?: JsonNull
        val files = files(result["content"], raw)
        var index = 0
        val content = (result["content"] as? JsonArray)?.map { item ->
            val fields = item as? JsonObject
            val type = fields?.text("type")
            if (fields == null || (type != "image" && !(type == "resource" && fields["resource"] is JsonObject))) return@map item
            val file = files[index++]
            buildJsonObject {
                put("type", type)
                put("filename", file.suggestedFilename)
                put("mimeType", file.mimeType)
                put("bytes", file.data.size)
            }
        }
        return RemoteMCPToolResult(result["structuredContent"] ?: content?.let(::JsonArray) ?: JsonNull, files)
    }

    suspend fun page(method: String, key: String, cursor: String?, params: Map<String, JsonElement> = emptyMap()): Pair<List<JsonElement>, String?> {
        if (protocolVersion == null) throw RemoteMCPError("MCP protocol error: connection is not ready")
        val result = request(method, JsonObject(params + listOfNotNull(cursor?.let { "cursor" to JsonPrimitive(it) }))) as? JsonObject ?: throw RemoteMCPError.invalidResponse
        val items = result[key] as? JsonArray ?: throw RemoteMCPError.invalidResponse
        val next = result.text("nextCursor")
        if (next != null && next == cursor) throw RemoteMCPError("MCP protocol error: $method repeated its cursor")
        return items to next?.takeIf { it.isNotEmpty() }
    }

    suspend fun readResource(uri: String): List<JsonElement> {
        val result = request("resources/read", buildJsonObject { put("uri", uri) }) as? JsonObject ?: throw RemoteMCPError.invalidResponse
        return result["contents"] as? JsonArray ?: throw RemoteMCPError.invalidResponse
    }

    fun observeNotifications(changed: suspend () -> Unit) {
        toolsChanged = changed
        if (transport != RemoteMCPTransport.StreamableHttp || notifications != null) return
        notifications = scope.launch { listenForNotifications() }
    }

    fun setAccessToken(token: String) {
        accessToken = token
    }

    fun disconnect() {
        protocolVersion = null
        toolsChanged = null
        sessionId = null
        legacyMessageEndpoint = null
        legacyCall?.cancel()
        failLegacy(kotlinx.coroutines.CancellationException("MCP connection closed"))
        scope.cancel()
    }

    private suspend fun listTools(): List<RemoteMCPTool> {
        val tools = mutableListOf<RemoteMCPTool>()
        val names = mutableSetOf<String>()
        var cursor: String? = null
        repeat(MAX_TOOL_PAGES) {
            val result = request("tools/list", JsonObject(listOfNotNull(cursor?.let { "cursor" to JsonPrimitive(it) }).toMap())) as? JsonObject ?: throw RemoteMCPError.invalidResponse
            val values = result["tools"] as? JsonArray ?: throw RemoteMCPError.invalidResponse
            values.forEach { value ->
                val fields = value as? JsonObject ?: throw RemoteMCPError.invalidResponse
                val name = fields.text("name")?.takeIf { it.isNotEmpty() && names.add(it) } ?: throw RemoteMCPError.invalidResponse
                val input = fields["inputSchema"] as? JsonObject ?: throw RemoteMCPError.invalidResponse
                tools += RemoteMCPTool(name, fields.text("title") ?: name, fields.text("description"), input, fields["outputSchema"])
                if (tools.size > MAX_TOOLS) throw RemoteMCPError("The MCP server exposed more than 500 tools.")
            }
            cursor = result.text("nextCursor") ?: return tools
        }
        throw RemoteMCPError("The MCP server exposed more than 500 tools.")
    }

    private suspend fun request(method: String, params: JsonElement): JsonElement {
        val id = ids.getAndIncrement()
        val response = send(buildJsonObject {
            put("jsonrpc", "2.0")
            put("id", id)
            put("method", method)
            put("params", params)
        }, expectedId = id) as? JsonObject
        if ((response?.get("id") as? JsonPrimitive)?.intOrNull != id) throw RemoteMCPError.invalidResponse
        (response["error"] as? JsonObject)?.let { throw serverError(it) }
        return response["result"] ?: throw RemoteMCPError.invalidResponse
    }

    private suspend fun notify(method: String, params: JsonElement) {
        send(buildJsonObject {
            put("jsonrpc", "2.0")
            put("method", method)
            put("params", params)
        }, expectedId = null, acceptsEmpty = true)
    }

    private suspend fun send(payload: JsonObject, expectedId: Int?, acceptsEmpty: Boolean = false): JsonElement? {
        val selected = transport
        return when (selected) {
            RemoteMCPTransport.Sse -> {
                if (legacyMessageEndpoint == null) openLegacy()
                sendLegacy(payload, expectedId)
            }
            RemoteMCPTransport.StreamableHttp, null -> try {
                sendStreamable(payload, expectedId, acceptsEmpty).also { transport = RemoteMCPTransport.StreamableHttp }
            } catch (error: RemoteMCPError) {
                if (selected != null || error.status !in setOf(400, 404, 405)) throw error
                OxLog.info("mcp.transport.fallback", "endpoint" to LogPrivacy.url(endpoint), "status" to error.status)
                openLegacy()
                transport = RemoteMCPTransport.Sse
                sendLegacy(payload, expectedId)
            }
        }
    }

    private suspend fun sendStreamable(payload: JsonObject, expectedId: Int?, acceptsEmpty: Boolean): JsonElement? {
        val body = payload.toString().toByteArray()
        if (body.size > MAX_BYTES) throw RemoteMCPError("MCP protocol error: request exceeds the 4 MiB limit")
        val request = Request.Builder().url(endpoint).post(body.toRequestBody(JSON))
            .header("Accept", "application/json, text/event-stream")
            .apply {
                accessToken?.let { header("Authorization", "Bearer $it") }
                (protocolVersion ?: if (payload.text("method") == "initialize") null else protocolVersion)?.let { header("MCP-Protocol-Version", it) }
                sessionId?.let { header("MCP-Session-Id", it) }
            }.build()
        execute(client, request).use { response ->
            response.header("MCP-Session-Id")?.takeIf { it.isNotEmpty() }?.let { sessionId = it }
            if (response.code == 401 || response.code == 403) throw RemoteMCPError.authorizationRequired(response.header("WWW-Authenticate"))
            val data = bounded(response)
            if (!response.isSuccessful) {
                if (response.code == 404 && sessionId != null && payload.text("method") != "initialize") throw RemoteMCPError("The MCP server ended the session.", sessionExpired = true)
                if (response.code in setOf(400, 404, 405)) {
                    val fields = runCatching { Json.parseToJsonElement(String(data)) as JsonObject }.getOrNull()
                    if (fields?.text("jsonrpc") == "2.0") (fields["error"] as? JsonObject)?.let { throw serverError(it) }
                }
                throw RemoteMCPError.http(response.code)
            }
            if (data.isEmpty() && acceptsEmpty) return null
            if (data.isEmpty()) throw RemoteMCPError.invalidResponse
            if (response.header("Content-Type").orEmpty().lowercase().contains("text/event-stream")) {
                val values = sseValues(String(data))
                values.filter { (it as? JsonObject)?.get("id") == null }.forEach(::receiveNotification)
                return if (expectedId != null) values.firstOrNull { ((it as? JsonObject)?.get("id") as? JsonPrimitive)?.intOrNull == expectedId } else values.lastOrNull()
            }
            return runCatching { Json.parseToJsonElement(String(data)) }.getOrElse { throw RemoteMCPError.invalidResponse }
        }
    }

    private suspend fun openLegacy() {
        val request = Request.Builder().url(endpoint).get().header("Accept", "text/event-stream")
            .apply { accessToken?.let { header("Authorization", "Bearer $it") } }.build()
        val call = streaming.newCall(request)
        legacyCall = call
        val response = execute(call)
        if (response.code == 401 || response.code == 403) {
            response.close()
            throw RemoteMCPError.authorizationRequired(response.header("WWW-Authenticate"))
        }
        if (!response.isSuccessful) {
            response.close()
            throw RemoteMCPError.http(response.code)
        }
        if (!response.header("Content-Type").orEmpty().lowercase().contains("text/event-stream")) {
            response.close()
            throw RemoteMCPError.invalidResponse
        }
        val ready = CompletableDeferred<String>()
        legacyEndpoint = ready
        legacyError = null
        legacyStream = scope.launch { receiveLegacy(response) }
        legacyMessageEndpoint = try {
            withTimeout(30_000) { ready.await() }
        } catch (error: kotlinx.coroutines.TimeoutCancellationException) {
            failLegacy(RemoteMCPError("MCP protocol error: legacy SSE endpoint timed out"))
            throw RemoteMCPError("MCP protocol error: legacy SSE endpoint timed out")
        }
        OxLog.info("mcp.transport.ready", "transport" to "legacySSE", "endpoint" to LogPrivacy.url(endpoint))
    }

    private fun receiveLegacy(response: Response) {
        var event: String? = null
        val data = StringBuilder()
        try {
            response.use {
                val source = response.body.source()
                while (true) {
                    val line = source.readUtf8Line() ?: break
                    when {
                        line.isEmpty() -> {
                            legacyEvent(event, data.toString())
                            event = null
                            data.clear()
                        }
                        line.startsWith("event:") -> event = field(line, "event:")
                        line.startsWith("data:") -> {
                            if (data.isNotEmpty()) data.append('\n')
                            data.append(field(line, "data:"))
                            if (data.length > MAX_BYTES) throw RemoteMCPError.tooLarge
                        }
                    }
                }
                legacyEvent(event, data.toString())
                throw RemoteMCPError("MCP protocol error: legacy SSE connection closed")
            }
        } catch (error: Throwable) {
            failLegacy(error)
        }
    }

    private fun legacyEvent(name: String?, data: String) {
        if (data.isEmpty()) return
        if (name == "endpoint") {
            val resolved = legacyMessageEndpoint(data) ?: throw RemoteMCPError.invalidResponse
            if (legacyMessageEndpoint != null) throw RemoteMCPError.invalidResponse
            legacyEndpoint?.complete(resolved)
            return
        }
        if (name != null && name != "message") throw RemoteMCPError.invalidResponse
        val value = runCatching { Json.parseToJsonElement(data) }.getOrElse { throw RemoteMCPError.invalidResponse }
        val id = ((value as? JsonObject)?.get("id") as? JsonPrimitive)?.intOrNull
        if (id == null) receiveNotification(value) else pending.remove(id)?.complete(value)
    }

    private suspend fun sendLegacy(payload: JsonObject, expectedId: Int?): JsonElement? {
        legacyError?.let { throw it }
        val target = legacyMessageEndpoint ?: throw RemoteMCPError.invalidResponse
        val body = payload.toString().toByteArray()
        if (body.size > MAX_BYTES) throw RemoteMCPError("MCP protocol error: request exceeds the 4 MiB limit")
        if (expectedId == null) {
            postLegacy(body, target)
            return null
        }
        val reply = CompletableDeferred<JsonElement>()
        pending[expectedId] = reply
        try {
            postLegacy(body, target)
            return withTimeout(60_000) { reply.await() }
        } catch (error: kotlinx.coroutines.TimeoutCancellationException) {
            throw RemoteMCPError("MCP protocol error: legacy SSE request timed out")
        } finally {
            pending.remove(expectedId)
        }
    }

    private suspend fun postLegacy(body: ByteArray, target: String) {
        val request = Request.Builder().url(target).post(body.toRequestBody(JSON)).header("Accept", "application/json")
            .apply { accessToken?.let { header("Authorization", "Bearer $it") } }.build()
        execute(client, request).use { response ->
            if (response.code == 401 || response.code == 403) throw RemoteMCPError.authorizationRequired(response.header("WWW-Authenticate"))
            if (!response.isSuccessful) throw RemoteMCPError.http(response.code)
        }
    }

    private fun failLegacy(error: Throwable) {
        legacyError = error
        legacyEndpoint?.completeExceptionally(error)
        pending.values.forEach { it.completeExceptionally(error) }
        pending.clear()
    }

    private suspend fun listenForNotifications() {
        var delayMs = 1_000L
        while (protocolVersion != null) {
            val request = Request.Builder().url(endpoint).get().header("Accept", "text/event-stream").apply {
                accessToken?.let { header("Authorization", "Bearer $it") }
                protocolVersion?.let { header("MCP-Protocol-Version", it) }
                sessionId?.let { header("MCP-Session-Id", it) }
            }.build()
            try {
                execute(streaming, request).use { response ->
                    if (!response.isSuccessful || !response.header("Content-Type").orEmpty().lowercase().contains("text/event-stream")) {
                        OxLog.info("mcp.notifications.unavailable", "status" to response.code)
                        return
                    }
                    delayMs = 1_000
                    val source = response.body.source()
                    while (true) {
                        val line = source.readUtf8Line() ?: break
                        if (line.startsWith("data:")) runCatching { Json.parseToJsonElement(field(line, "data:")) }.getOrNull()?.let(::receiveNotification)
                    }
                }
            } catch (error: IOException) {
                OxLog.info("mcp.notifications.reconnect", "delayMs" to delayMs, "message" to LogPrivacy.text(error.message.orEmpty()))
            }
            kotlinx.coroutines.delay(delayMs)
            delayMs = minOf(delayMs * 2, 30_000)
        }
    }

    private fun receiveNotification(value: JsonElement) {
        val fields = value as? JsonObject ?: return
        if (fields["id"] != null) return
        val method = fields.text("method") ?: return
        val changed = toolsChanged
        if (method != "notifications/tools/list_changed" || changed == null) {
            OxLog.info("mcp.notification.ignored", "method" to method)
            return
        }
        scope.launch { changed() }
    }

    private fun legacyMessageEndpoint(raw: String): String? {
        val base = endpoint.toHttpUrlOrNull() ?: return null
        val url = base.resolve(raw.trim()) ?: return null
        if (url.username.isNotEmpty() || url.password.isNotEmpty() || url.fragment != null || url.scheme != base.scheme || url.host != base.host || url.port != base.port) return null
        return url.toString()
    }

    private fun files(content: JsonElement?, value: JsonElement): List<RemoteMCPFile> {
        val decoded = (content as? JsonArray).orEmpty().mapNotNull(::fileContent)
        if (decoded.size > MAX_FILES || decoded.sumOf { it.first.size } > MAX_FILE_BYTES) throw RemoteMCPError("MCP protocol error: tool files exceed four attachments or 2 MiB combined")
        val structured = if (decoded.size == 1) (value as? JsonObject)?.let { it.text("filename") ?: (it["result"] as? JsonObject)?.text("filename") } else null
        return decoded.mapIndexed { index, (data, filename, mimeType) ->
            val stem = if (decoded.size == 1) "FileItem" else "FileItem ${index + 1}"
            val fallback = android.webkit.MimeTypeMap.getSingleton().getExtensionFromMimeType(mimeType)?.let { "$stem.$it" } ?: "$stem.bin"
            RemoteMCPFile(data, filename ?: structured ?: fallback, mimeType)
        }
    }

    private fun fileContent(value: JsonElement): Triple<ByteArray, String?, String>? {
        val fields = value as? JsonObject ?: return null
        when (fields.text("type")) {
            "image" -> {
                val data = fields.text("data")?.let { runCatching { java.util.Base64.getDecoder().decode(it) }.getOrNull() }
                val mimeType = fields.text("mimeType")?.takeIf { it.lowercase().startsWith("image/") }
                if (data == null || mimeType == null) throw RemoteMCPError("MCP protocol error: tool returned invalid image content")
                return Triple(data, null, mimeType)
            }
            "resource" -> {
                val resource = fields["resource"] as? JsonObject ?: return null
                val text = resource.text("text")
                val blob = resource.text("blob")
                if ((text == null) == (blob == null)) throw RemoteMCPError("MCP protocol error: tool returned invalid embedded resource content")
                val data = text?.toByteArray() ?: runCatching { java.util.Base64.getDecoder().decode(blob) }.getOrElse { throw RemoteMCPError("MCP protocol error: tool returned invalid embedded resource data") }
                val mimeType = resource.text("mimeType") ?: if (text == null) "application/octet-stream" else "text/plain"
                val filename = resource.text("uri")?.substringAfterLast('/')?.let { java.net.URLDecoder.decode(it, "UTF-8") }?.takeIf { it.isNotEmpty() }
                return Triple(data, filename, mimeType)
            }
            else -> return null
        }
    }

    private suspend fun execute(client: OkHttpClient, request: Request): Response = execute(client.newCall(request))

    private suspend fun execute(call: Call): Response = withContext(Dispatchers.IO) {
        suspendCancellableCoroutine { continuation ->
            continuation.invokeOnCancellation { call.cancel() }
            call.enqueue(object : Callback {
                override fun onFailure(call: Call, e: IOException) = continuation.resumeWithException(RemoteMCPError("Could not reach the MCP server: ${e.message ?: e.javaClass.simpleName}"))
                override fun onResponse(call: Call, response: Response) = continuation.resume(response)
            })
        }
    }

    private fun bounded(response: Response): ByteArray {
        val source = response.body.source()
        val buffer = okio.Buffer()
        while (source.read(buffer, 64 * 1024) != -1L) if (buffer.size > MAX_BYTES) throw RemoteMCPError.tooLarge
        return buffer.readByteArray()
    }

    private companion object {
        val SUPPORTED_VERSIONS = listOf("2024-11-05", "2025-03-26", "2025-06-18", "2025-11-25")
        val REQUESTED_VERSION = SUPPORTED_VERSIONS.last()
        const val MAX_BYTES = 4 * 1024 * 1024
        const val MAX_TOOLS = 500
        const val MAX_TOOL_PAGES = 20
        const val MAX_FILES = 4
        const val MAX_FILE_BYTES = 2 * 1024 * 1024
        val JSON = "application/json".toMediaType()

        fun JsonObject.text(key: String) = (this[key] as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull

        fun field(line: String, prefix: String) = line.removePrefix(prefix).removePrefix(" ")

        fun contentText(value: JsonElement?) = (value as? JsonArray)?.mapNotNull { ((it as? JsonObject)?.get("text") as? JsonPrimitive)?.contentOrNull }?.joinToString("\n")

        fun serverError(error: JsonObject) = RemoteMCPError("MCP server error ${(error["code"] as? JsonPrimitive)?.intOrNull ?: -32_000}: ${error.text("message") ?: "Unknown error"}")

        fun sseValues(text: String): List<JsonElement> {
            val values = mutableListOf<JsonElement>()
            val data = mutableListOf<String>()
            fun flush() {
                if (data.isEmpty()) return
                val joined = data.joinToString("\n")
                data.clear()
                if (joined.isEmpty()) return
                values += runCatching { Json.parseToJsonElement(joined) }.getOrElse { throw RemoteMCPError.invalidResponse }
            }
            text.lines().forEach { line ->
                if (line.isEmpty()) flush() else if (line.startsWith("data:")) data += line.removePrefix("data:").trim()
            }
            flush()
            if (values.isEmpty()) throw RemoteMCPError.invalidResponse
            return values
        }
    }
}

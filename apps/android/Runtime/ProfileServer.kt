package ai.openox.ox.runtime

import ai.openox.ox.android.remote.HostError
import ai.openox.ox.runtime.LocalHost
import ai.openox.ox.diagnostics.LogContext
import ai.openox.ox.diagnostics.LogRequest
import ai.openox.ox.diagnostics.OxLog
import java.io.BufferedInputStream
import java.io.EOFException
import java.io.InputStream
import java.io.OutputStream
import java.net.Inet4Address
import java.net.Inet6Address
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.NetworkInterface
import java.net.ServerSocket
import java.net.Socket
import java.security.MessageDigest
import java.util.Base64
import java.util.concurrent.atomic.AtomicInteger
import kotlin.time.Duration.Companion.minutes
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonObject

class ProfileServer(private val host: LocalHost, private val loopback: Boolean, private val port: Int = DEFAULT_PORT) {
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private val lock = Any()
    private var ingress: List<InetAddress> = emptyList()
    private var listeners: List<ServerSocket> = emptyList()
    private var monitor: Job? = null
    private val clients = mutableSetOf<Socket>()

    var allowsConnections: Boolean = false
        set(value) {
            if (field == value) return
            field = value
            if (value) start() else stop()
        }

    private fun start() {
        if (monitor != null) return
        OxLog.info("profileServer.starting", "mode" to if (loopback) "debug-loopback" else "tailscale", "port" to port)
        monitor = scope.launch {
            while (isActive) {
                refreshIngress()
                delay(INGRESS_POLL_MS)
            }
        }
    }

    fun stop() {
        monitor?.cancel()
        monitor = null
        synchronized(lock) {
            closeListeners()
            ingress = emptyList()
        }
        OxLog.info("profileServer.stopped")
    }

    fun close() {
        stop()
        scope.cancel()
    }

    private fun refreshIngress() {
        val next = currentIngress()
        synchronized(lock) {
            if (next == ingress && listeners.isNotEmpty()) return
            closeListeners()
            ingress = next
            if (next.isEmpty()) {
                OxLog.info("profileServer.unavailable", "reason" to "no Tailscale address")
                return
            }
            listeners = next.mapNotNull { address -> listen(address) }
        }
    }

    private fun currentIngress(): List<InetAddress> {
        val tailscale = runCatching { NetworkInterface.getNetworkInterfaces()?.toList().orEmpty() }.getOrDefault(emptyList())
            .filter { runCatching { it.isUp }.getOrDefault(false) }
            .flatMap { it.inetAddresses.toList() }
            .filter(::isTailscale)
        return (if (loopback) listOf(InetAddress.getByName("127.0.0.1")) else emptyList()) + tailscale.sortedBy { it.hostAddress }
    }

    private fun listen(address: InetAddress): ServerSocket? = try {
        val server = ServerSocket().apply {
            reuseAddress = true
            bind(InetSocketAddress(address, port))
        }
        scope.launch { accept(server) }
        OxLog.info("profileServer.ready", "address" to address.hostAddress, "port" to port)
        server
    } catch (error: Exception) {
        OxLog.warning("profileServer.failed", error, "address" to address.hostAddress, "port" to port)
        null
    }

    private fun closeListeners() {
        listeners.forEach { runCatching { it.close() } }
        listeners = emptyList()
        synchronized(clients) {
            clients.forEach { runCatching { it.close() } }
            clients.clear()
        }
    }

    private fun accept(server: ServerSocket) {
        while (!server.isClosed) {
            val socket = try { server.accept() } catch (_: Exception) { return }
            val admitted = synchronized(clients) { clients.size < MAX_CLIENTS && clients.add(socket) }
            if (!admitted) {
                runCatching { socket.close() }
                continue
            }
            scope.launch {
                try {
                    serve(socket)
                } catch (error: Exception) {
                    if (error !is EOFException) OxLog.warning("profileServer.connection.failed", error)
                } finally {
                    synchronized(clients) { clients.remove(socket) }
                    runCatching { socket.close() }
                }
            }
        }
    }

    private suspend fun serve(socket: Socket) {
        val input = BufferedInputStream(socket.getInputStream())
        val output = socket.getOutputStream()
        val headers = readHandshake(input) ?: return
        val key = headers["sec-websocket-key"]
        if (headers["upgrade"]?.lowercase() != "websocket" || key == null) {
            output.write("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n".toByteArray())
            return
        }
        if ("origin" in headers) {
            OxLog.warning("profileServer.rejected", "reason" to "browser origin")
            output.write("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n".toByteArray())
            return
        }
        val accept = Base64.getEncoder().encodeToString(MessageDigest.getInstance("SHA-1").digest((key + WEBSOCKET_GUID).toByteArray()))
        output.write("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: $accept\r\n\r\n".toByteArray())
        output.flush()
        OxLog.info("profileServer.connected", "clients" to synchronized(clients) { clients.size })
        val frames = FrameWriter(output)
        val pending = AtomicInteger(0)
        var message = java.io.ByteArrayOutputStream()
        while (true) {
            val frame = readFrame(input)
            when (frame.opcode) {
                OPCODE_CLOSE -> {
                    frames.send(OPCODE_CLOSE, ByteArray(0))
                    return
                }
                OPCODE_PING -> frames.send(OPCODE_PONG, frame.payload)
                OPCODE_PONG -> Unit
                OPCODE_TEXT, OPCODE_BINARY, OPCODE_CONTINUATION -> {
                    message.write(frame.payload)
                    if (message.size() > MAX_MESSAGE_BYTES) throw IllegalStateException("Profile request limit exceeded")
                    if (!frame.fin) continue
                    val data = message.toString(Charsets.UTF_8.name())
                    message = java.io.ByteArrayOutputStream()
                    if (pending.incrementAndGet() > MAX_PENDING) throw IllegalStateException("Profile request limit exceeded")
                    scope.launch {
                        try {
                            respond(data)?.let { reply ->
                                try {
                                    frames.send(OPCODE_TEXT, reply.toByteArray())
                                } catch (error: java.io.IOException) {
                                    OxLog.info("profileServer.reply.dropped", "reason" to "disconnected", "bytes" to reply.length)
                                }
                            }
                        } finally {
                            pending.decrementAndGet()
                        }
                    }
                }
                else -> throw IllegalStateException("Unsupported WebSocket opcode ${frame.opcode}")
            }
        }
    }

    private suspend fun respond(data: String): String? {
        val value = runCatching { json.parseToJsonElement(data) }.getOrNull() ?: return failure(null, PARSE_ERROR, "Parse error")
        if (value is JsonArray) {
            if (value.isEmpty() || value.size > MAX_BATCH) return failure(null, INVALID_REQUEST, "Invalid Request")
            val responses = value.mapNotNull { request(it) }
            return if (responses.isEmpty()) null else JsonArray(responses).toString()
        }
        return request(value)?.toString()
    }

    private suspend fun request(value: JsonElement): JsonElement? {
        val request = value as? JsonObject
        val method = (request?.get("method") as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull
        val id = request?.get("id")
        if (request == null || (request["jsonrpc"] as? JsonPrimitive)?.contentOrNull != "2.0" || method == null || !validId(id)) {
            return failureObject(null, INVALID_REQUEST, "Invalid Request")
        }
        val params = when (val raw = request["params"]) {
            null, JsonArray(emptyList()) -> JsonObject(emptyMap())
            is JsonObject -> raw
            else -> return id?.let { failureObject(it, INVALID_PARAMS_CODE, "Parameters must be an object") }
        }
        val logRequest = (id as? JsonPrimitive)?.takeIf { it !is JsonNull }?.content?.take(64)?.let(::LogRequest)
        val started = System.nanoTime()
        val response = LogContext.withRequest(logRequest) {
            try {
                val result = host.requestFromNetwork(method, params)
                buildJsonObject {
                    put("jsonrpc", "2.0")
                    put("id", id ?: JsonNull)
                    put("result", result)
                }
            } catch (error: CancellationException) {
                throw error
            } catch (error: HostError.Rpc) {
                failed(method, error.code, error, started)
                failureObject(id, error.code, error.message ?: "Request failed")
            } catch (error: Exception) {
                failed(method, INTERNAL_ERROR, error, started)
                failureObject(id, INTERNAL_ERROR, error.message ?: "Request failed")
            }
        }
        logRequest?.finish()
        return if (id == null) null else response
    }

    private fun failed(method: String, code: Int, error: Exception, started: Long) {
        OxLog.warning("ProfileRPC.failed", error, "method" to method, "code" to code, "durationMs" to (System.nanoTime() - started) / 1_000_000)
    }

    private fun validId(id: JsonElement?): Boolean = id == null || id is JsonNull || (id is JsonPrimitive && (id.isString || id.content.toDoubleOrNull() != null))

    private fun failure(id: JsonElement?, code: Int, message: String) = failureObject(id, code, message).toString()

    private fun failureObject(id: JsonElement?, code: Int, message: String) = buildJsonObject {
        put("jsonrpc", "2.0")
        put("id", id ?: JsonNull)
        putJsonObject("error") {
            put("code", code)
            put("message", message)
        }
    }

    private class Frame(val fin: Boolean, val opcode: Int, val payload: ByteArray)

    private class FrameWriter(private val output: OutputStream) {
        fun send(opcode: Int, payload: ByteArray) = synchronized(this) {
            output.write(0x80 or opcode)
            when {
                payload.size < 126 -> output.write(payload.size)
                payload.size <= 0xFFFF -> {
                    output.write(126)
                    output.write(payload.size ushr 8)
                    output.write(payload.size and 0xFF)
                }
                else -> {
                    output.write(127)
                    for (shift in 56 downTo 0 step 8) output.write(((payload.size.toLong() ushr shift) and 0xFF).toInt())
                }
            }
            output.write(payload)
            output.flush()
        }
    }

    private fun readHandshake(input: InputStream): Map<String, String>? {
        val lines = mutableListOf<String>()
        val line = StringBuilder()
        var total = 0
        while (true) {
            val byte = input.read()
            if (byte < 0) return null
            if (++total > MAX_HANDSHAKE_BYTES) return null
            if (byte == '\n'.code) {
                val text = line.toString().trimEnd('\r')
                line.clear()
                if (text.isEmpty()) break
                lines += text
            } else {
                line.append(byte.toChar())
            }
        }
        if (lines.firstOrNull()?.startsWith("GET ") != true) return null
        return lines.drop(1).mapNotNull { header ->
            val colon = header.indexOf(':').takeIf { it > 0 } ?: return@mapNotNull null
            header.substring(0, colon).trim().lowercase() to header.substring(colon + 1).trim()
        }.toMap()
    }

    private fun readFrame(input: InputStream): Frame {
        fun next(): Int = input.read().also { if (it < 0) throw EOFException() }
        val first = next()
        val second = next()
        var length = (second and 0x7F).toLong()
        if (length == 126L) length = ((next() shl 8) or next()).toLong()
        else if (length == 127L) length = (0 until 8).fold(0L) { value, _ -> (value shl 8) or next().toLong() }
        if (length > MAX_MESSAGE_BYTES) throw IllegalStateException("Profile request limit exceeded")
        val masked = second and 0x80 != 0
        if (!masked) throw IllegalStateException("Client frames must be masked")
        val mask = ByteArray(4) { next().toByte() }
        val payload = ByteArray(length.toInt())
        var read = 0
        while (read < payload.size) {
            val count = input.read(payload, read, payload.size - read)
            if (count < 0) throw EOFException()
            read += count
        }
        for (index in payload.indices) payload[index] = (payload[index].toInt() xor mask[index % 4].toInt()).toByte()
        return Frame(first and 0x80 != 0, first and 0x0F, payload)
    }

    private companion object {
        const val DEFAULT_PORT = 9876
        const val MAX_CLIENTS = 8
        const val MAX_PENDING = 16
        const val MAX_MESSAGE_BYTES = 96L * 1024 * 1024
        const val MAX_HANDSHAKE_BYTES = 16 * 1024
        const val INGRESS_POLL_MS = 2_000L
        const val WEBSOCKET_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"
        const val OPCODE_CONTINUATION = 0x0
        const val OPCODE_TEXT = 0x1
        const val OPCODE_BINARY = 0x2
        const val OPCODE_CLOSE = 0x8
        const val OPCODE_PING = 0x9
        const val OPCODE_PONG = 0xA
        const val PARSE_ERROR = -32700
        const val INVALID_PARAMS_CODE = -32602
        const val MAX_BATCH = 64
        const val INVALID_REQUEST = -32600
        const val INTERNAL_ERROR = -32603
        val REQUEST_TIMEOUT = 10.minutes
        val json = Json { ignoreUnknownKeys = true }

        fun isTailscale(address: InetAddress): Boolean {
            val bytes = address.address
            return when (address) {
                is Inet4Address -> (bytes[0].toInt() and 0xFF) == 100 && (bytes[1].toInt() and 0xFF) in 64..127
                is Inet6Address -> bytes.take(6).map { it.toInt() and 0xFF } == listOf(0xfd, 0x7a, 0x11, 0x5c, 0xa1, 0xe0)
                else -> false
            }
        }
    }
}

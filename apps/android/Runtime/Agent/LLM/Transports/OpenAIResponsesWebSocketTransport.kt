package ai.openox.ox.runtime.agent.llm

import ai.openox.ox.diagnostics.OxLog
import ai.openox.ox.platform.models.jsonString
import java.security.MessageDigest
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.TimeUnit
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.withTimeout
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener

/**
 * Responses over a pooled WebSocket for providers that opt in (ChatGPT), as iOS OpenAIResponsesWebSocketTransport:
 * one connection per session and account, reused while idle for 75 s and at most 55 min, with previous_response_id
 * delta continuations; any failure before the first event falls back to SSE for 60 s.
 */
internal object OpenAIResponsesWebSocketPool {
    private class Entry(val socket: WebSocket, val events: Channel<Result<JsonObject>>, val createdAt: Long) {
        @Volatile var busy = false
        @Volatile var lastUsed = System.currentTimeMillis()
        @Volatile var continuation: Continuation? = null
        @Volatile var open = true
    }

    private class Continuation(val requestBody: JsonObject, val responseId: String, val output: JsonArray)

    private val entries = ConcurrentHashMap<String, Entry>()
    private val fallbacks = ConcurrentHashMap<String, Long>()

    /** Streams through the pool; null when the caller should use SSE. Throws only after events were received. */
    suspend fun stream(transports: ModelTransports, request: ModelRequest, body: JsonObject, handler: ResponsesEvents): String? {
        val session = request.sessionId.ifEmpty { return null }
        fallbacks[session]?.let { until -> if (until > System.currentTimeMillis()) return null else fallbacks.remove(session) }
        val account = account(request)
        val key = "$session\n$account"
        repeat(2) { attempt ->
            val (entry, reused) = acquire(transports, request, key)
            try {
                val message = requestBody(body, entry.continuation)
                if (!entry.socket.send(message.toString())) throw ModelFailure("ChatGPT WebSocket send failed")
                OxLog.info("responsesWebSocket.send", "connection" to if (reused) "reused" else "new", "continuation" to if (message.containsKey("previous_response_id")) "delta" else "full")
                withTimeout(FIRST_EVENT_MS) { next(entry, handler) }
                while (true) if (next(entry, handler)) break
                entry.continuation = handler.responseId?.let { id -> handler.output?.let { Continuation(body, id, it) } }
                release(key, entry, keep = true)
                return handler.reason
            } catch (error: CancellationException) {
                release(key, entry, keep = false)
                if (handler.received) throw error
                OxLog.warning("responsesWebSocket.firstEventTimeout")
            } catch (error: Exception) {
                release(key, entry, keep = false)
                if (handler.received) throw error
                if (reused && attempt == 0) return@repeat
                OxLog.warning("responsesWebSocket.fallback", "message" to error.message?.take(200))
            }
            fallbacks[session] = System.currentTimeMillis() + FALLBACK_MS
            return null
        }
        return null
    }

    private suspend fun next(entry: Entry, handler: ResponsesEvents): Boolean {
        val event = entry.events.receive().getOrThrow()
        if (((event["error"] as? JsonObject)?.get("code") as? JsonPrimitive)?.content == "previous_response_not_found") {
            throw ModelFailure("WebSocket continuation unavailable: previous_response_not_found")
        }
        return handler.handle(event)
    }

    private fun acquire(transports: ModelTransports, request: ModelRequest, key: String): Pair<Entry, Boolean> {
        val now = System.currentTimeMillis()
        entries[key]?.let { entry ->
            if (!entry.busy && entry.open && now - entry.lastUsed < IDLE_MS && now - entry.createdAt < MAX_AGE_MS) {
                entry.busy = true
                return entry to true
            }
            if (!entry.busy) {
                entry.socket.close(1000, "connection_age_limit")
                entries.remove(key)
            }
        }
        val events = Channel<Result<JsonObject>>(Channel.UNLIMITED)
        val url = "${request.provider.url.trimEnd('/')}/responses".replaceFirst("https://", "wss://").replaceFirst("http://", "ws://")
        val headers = Request.Builder().url(url.replaceFirst("wss://", "https://").replaceFirst("ws://", "http://")).apply {
            request.key?.let { header("Authorization", "Bearer $it") }
            request.provider.options.headers.forEach { (name, value) -> header(name, value) }
            header(request.provider.options.sessionHeader ?: "x-session-id", request.sessionId)
            header("x-client-request-id", request.sessionId)
        }.build()
        lateinit var entry: Entry
        val socket = transports.http.newBuilder().pingInterval(20, TimeUnit.SECONDS).build().newWebSocket(headers, object : WebSocketListener() {
            override fun onMessage(webSocket: WebSocket, text: String) {
                val parsed = runCatching { Json.parseToJsonElement(text) as JsonObject }
                events.trySend(parsed.fold({ Result.success(it) }, { Result.failure(ModelFailure("Invalid ChatGPT WebSocket event")) }))
            }

            override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
                entry.open = false
                events.trySend(Result.failure(ModelFailure("ChatGPT WebSocket failed: ${t.message ?: response?.code}")))
            }

            override fun onClosed(webSocket: WebSocket, code: Int, reason: String) {
                entry.open = false
                events.trySend(Result.failure(ModelFailure("ChatGPT WebSocket closed ($code)")))
            }
        })
        entry = Entry(socket, events, now).also { it.busy = true }
        if (entries.putIfAbsent(key, entry) != null) return entry.also { it.continuation = null } to false
        return entry to false
    }

    private fun release(key: String, entry: Entry, keep: Boolean) {
        entry.busy = false
        entry.lastUsed = System.currentTimeMillis()
        if (keep && entry.open) return
        entry.socket.close(1000, "done")
        entry.events.close()
        entries.remove(key, entry)
    }

    /** The request body, continuing the previous response with only the new input when nothing else changed, as iOS OpenAIResponsesWebSocketBody. */
    private fun requestBody(body: JsonObject, continuation: Continuation?): JsonObject {
        val delta = continuation?.let { inputDelta(body, it) }
        val base = body - "stream" - "background"
        val fields = if (delta != null) base + mapOf("previous_response_id" to JsonPrimitive(continuation.responseId), "input" to delta) else base
        return JsonObject(fields + ("type" to JsonPrimitive("response.create")))
    }

    private fun inputDelta(current: JsonObject, continuation: Continuation): JsonArray? {
        val previous = continuation.requestBody
        if (JsonObject(current - "input" - "previous_response_id").jsonString() != JsonObject(previous - "input" - "previous_response_id").jsonString()) return null
        val currentInput = current["input"] as? JsonArray ?: return null
        val previousInput = previous["input"] as? JsonArray ?: return null
        val baseline = previousInput.size + continuation.output.size
        if (currentInput.size < baseline) return null
        if (previousInput.indices.any { currentInput[it].jsonString() != previousInput[it].jsonString() }) return null
        if (continuation.output.indices.any { !replays(currentInput[previousInput.size + it], continuation.output[it]) }) return null
        return JsonArray(currentInput.drop(baseline))
    }

    private fun replays(replayed: JsonElement, original: JsonElement): Boolean = when {
        replayed is JsonObject && original is JsonObject -> replayed.all { (key, value) -> original[key]?.let { replays(value, it) } == true }
        replayed is JsonArray && original is JsonArray -> replayed.size == original.size && replayed.indices.all { replays(replayed[it], original[it]) }
        else -> replayed.jsonString() == original.jsonString()
    }

    private fun account(request: ModelRequest): String {
        val identity = request.provider.options.accountHeader?.let { header -> request.provider.options.headers.entries.firstOrNull { it.key.equals(header, true) }?.value }
            ?: request.key.orEmpty()
        return MessageDigest.getInstance("SHA-256").digest("${request.provider.url}\n$identity".toByteArray()).joinToString("") { "%02x".format(it) }
    }

    private const val FIRST_EVENT_MS = 15_000L
    private const val IDLE_MS = 75_000L
    private const val MAX_AGE_MS = 55 * 60_000L
    private const val FALLBACK_MS = 60_000L
}

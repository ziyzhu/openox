package ai.openox.ox.runtime.agent.connection

import ai.openox.ox.diagnostics.OxLog
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.receiveAsFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withTimeout
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.put
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener

class RemoteAgentError(message: String, val code: Int? = null) : Exception(message) {
    val isMissingRepository: Boolean get() = code == MISSING_REPOSITORY_CODE

    companion object {
        const val MISSING_REPOSITORY_CODE = -32003
        const val METHOD_NOT_FOUND_CODE = -32601

        fun disconnected(reason: String) = RemoteAgentError("The agent disconnected: $reason")
        fun timedOut(method: String) = RemoteAgentError("The agent did not answer $method in time")
        fun invalidResponse(method: String) = RemoteAgentError("The agent returned an invalid $method response")
    }
}

sealed interface RemoteAgentInbound {
    data class Event(val event: JsonElement, val seq: Int?) : RemoteAgentInbound
    data class Prompt(val params: JsonObject) : RemoteAgentInbound
    data class Changed(val params: JsonObject) : RemoteAgentInbound
    data class Disconnected(val reason: String) : RemoteAgentInbound
}

/**
 * JSON-RPC over one WebSocket to an `ox agent serve` endpoint: requests, conversation notifications, and the agent's
 * tools.call requests back into Ox, with reconnection while someone is waiting, as iOS RemoteAgentClient.
 */
class RemoteAgentClient(val endpoint: String, http: OkHttpClient) {
    private val client = http.newBuilder().pingInterval(PING_SECONDS, TimeUnit.SECONDS).readTimeout(0, TimeUnit.MILLISECONDS).build()
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private val lock = Mutex()
    private var socket: WebSocket? = null
    private var open: CompletableDeferred<WebSocket>? = null
    private val nextId = AtomicInteger()
    private val pending = ConcurrentHashMap<Int, Pair<String, CompletableDeferred<JsonElement>>>()
    private val listeners = ConcurrentHashMap<String, MutableSet<Channel<RemoteAgentInbound>>>()
    private val toolHandlers = ConcurrentHashMap<String, suspend (JsonObject) -> JsonElement>()
    private val opened = ConcurrentHashMap<String, Int>()
    var onConnect: (() -> Unit)? = null
    var onDisconnect: ((String) -> Unit)? = null

    val isConnected: Boolean get() = socket != null && open?.isCompleted == true

    suspend fun call(method: String, params: JsonElement = JsonObject(emptyMap()), timeoutMs: Long = 120_000): JsonElement {
        val socket = connected()
        val id = nextId.incrementAndGet()
        val answer = CompletableDeferred<JsonElement>()
        pending[id] = method to answer
        val started = System.nanoTime()
        try {
            val message = buildJsonObject {
                put("jsonrpc", "2.0")
                put("id", id)
                put("method", method)
                put("params", params)
            }
            if (!socket.send(message.toString())) throw RemoteAgentError.disconnected("send failed")
            return try {
                withTimeout(timeoutMs) { answer.await() }
            } catch (_: kotlinx.coroutines.TimeoutCancellationException) {
                throw RemoteAgentError.timedOut(method)
            }
        } finally {
            pending.remove(id)
            OxLog.info("remoteAgent.call", "endpoint" to endpoint, "method" to method, "durationMs" to (System.nanoTime() - started) / 1_000_000)
        }
    }

    fun inbound(conversationID: String): Flow<RemoteAgentInbound> {
        val channel = Channel<RemoteAgentInbound>(Channel.UNLIMITED)
        listeners.getOrPut(conversationID) { ConcurrentHashMap.newKeySet() }.add(channel)
        channel.invokeOnClose { listeners[conversationID]?.remove(channel) }
        return channel.receiveAsFlow()
    }

    fun close(conversationID: String) {
        listeners.remove(conversationID)?.forEach { it.close() }
    }

    fun setToolHandler(conversationID: String, handler: (suspend (JsonObject) -> JsonElement)?) {
        if (handler == null) toolHandlers.remove(conversationID) else toolHandlers[conversationID] = handler
    }

    fun isOpen(conversationID: String) = opened.containsKey(conversationID)

    fun latestSeq(conversationID: String): Int? = opened[conversationID]

    fun markOpen(conversationID: String, seq: Int) {
        opened.merge(conversationID, seq, ::maxOf)
    }

    fun drop(reason: String) {
        socket?.cancel()
        disconnected(socket, reason)
    }

    private suspend fun connected(): WebSocket {
        val waiting = lock.withLock {
            socket?.let { current -> open?.takeIf { it.isCompleted }?.let { return current } }
            open ?: CompletableDeferred<WebSocket>().also { deferred ->
                open = deferred
                OxLog.info("remoteAgent.connect", "endpoint" to endpoint)
                socket = client.newWebSocket(Request.Builder().url(endpoint.replaceFirst("ws", "http")).build(), Listener(deferred))
            }
        }
        return try {
            withTimeout(CONNECT_MS) { waiting.await() }
        } catch (_: kotlinx.coroutines.TimeoutCancellationException) {
            drop("The agent didn't answer the connection")
            throw RemoteAgentError.disconnected("The agent didn't answer the connection")
        }
    }

    private inner class Listener(private val ready: CompletableDeferred<WebSocket>) : WebSocketListener() {
        override fun onOpen(webSocket: WebSocket, response: Response) {
            OxLog.info("remoteAgent.open", "endpoint" to endpoint)
            ready.complete(webSocket)
            onConnect?.invoke()
        }

        override fun onMessage(webSocket: WebSocket, text: String) {
            val fields = runCatching { Json.parseToJsonElement(text) as JsonObject }.getOrNull() ?: return
            val method = (fields["method"] as? JsonPrimitive)?.contentOrNull
            if (method != null) {
                val params = fields["params"] as? JsonObject ?: JsonObject(emptyMap())
                val id = fields["id"]
                if (id != null && id != JsonNull) answer(webSocket, id, method, params) else route(method, params)
                return
            }
            val id = (fields["id"] as? JsonPrimitive)?.intOrNull ?: return
            val (name, answer) = pending.remove(id) ?: return
            val error = fields["error"] as? JsonObject
            if (error != null) answer.completeExceptionally(RemoteAgentError(((error["message"] as? JsonPrimitive)?.contentOrNull) ?: "$name failed", (error["code"] as? JsonPrimitive)?.intOrNull))
            else answer.complete(fields["result"] ?: JsonNull)
        }

        override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
            webSocket.close(1000, null)
            disconnected(webSocket, "The agent closed the connection (code $code)")
        }

        override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
            ready.completeExceptionally(RemoteAgentError.disconnected(t.message ?: t.javaClass.simpleName))
            disconnected(webSocket, t.message ?: t.javaClass.simpleName)
        }
    }

    private fun route(method: String, params: JsonObject) {
        val conversationID = (params["id"] as? JsonPrimitive)?.contentOrNull ?: return
        val inbound = when (method) {
            "conversations.event" -> {
                val seq = (params["seq"] as? JsonPrimitive)?.intOrNull
                if (seq != null && opened.containsKey(conversationID)) opened.merge(conversationID, seq, ::maxOf)
                RemoteAgentInbound.Event(params["event"] ?: JsonNull, seq)
            }
            "conversations.prompt" -> RemoteAgentInbound.Prompt(params)
            "conversations.changed" -> {
                if ((params["state"] as? JsonPrimitive)?.contentOrNull == "exited") opened.remove(conversationID)
                RemoteAgentInbound.Changed(params)
            }
            else -> return
        }
        listeners[conversationID]?.forEach { it.trySend(inbound) }
    }

    private fun answer(webSocket: WebSocket, id: JsonElement, method: String, params: JsonObject) {
        scope.launch {
            val conversationID = (params["id"] as? JsonPrimitive)?.contentOrNull
            val handler = conversationID?.let { toolHandlers[it] }
            val response = if (method == "tools.call" && handler != null) buildJsonObject {
                put("jsonrpc", "2.0")
                put("id", id)
                put("result", handler(params))
            } else buildJsonObject {
                OxLog.warning("remoteAgent.request.rejected", "method" to method)
                put("jsonrpc", "2.0")
                put("id", id)
                put("error", buildJsonObject {
                    put("code", -32601)
                    put("message", "Ox conversation is not running")
                })
            }
            if (!(socket ?: webSocket).send(response.toString())) OxLog.error("remoteAgent.request.replyFailed", "method" to method)
        }
    }

    private fun disconnected(webSocket: WebSocket?, reason: String) {
        if (webSocket == null || socket !== webSocket) return
        socket = null
        open = null
        opened.clear()
        OxLog.warning("remoteAgent.disconnect", "endpoint" to endpoint, "reason" to reason.take(200))
        pending.values.forEach { (_, answer) -> answer.completeExceptionally(RemoteAgentError.disconnected(reason)) }
        pending.clear()
        onDisconnect?.invoke(reason)
        listeners.values.flatten().forEach { it.trySend(RemoteAgentInbound.Disconnected(reason)) }
    }

    /** Waits briefly before a reconnect attempt, as iOS retryInterval. */
    suspend fun awaitRetry() = delay(RETRY_MS)

    companion object {
        const val RETRY_MS = 2_000L
        private const val CONNECT_MS = 20_000L
        private const val PING_SECONDS = 10L
    }
}

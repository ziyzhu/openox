package ai.openox.ox.runtime.agent.llm

import ai.openox.ox.diagnostics.OxLog
import ai.openox.ox.runtime.modelproviders.AuthKind
import ai.openox.ox.runtime.modelproviders.ProviderDefinition
import ai.openox.ox.runtime.modelproviders.WireProtocol
import java.io.IOException
import kotlin.coroutines.resume
import kotlin.coroutines.resumeWithException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import okhttp3.Call
import okhttp3.Callback
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.Response

/** Server-sent event streaming and HTTP failure messages shared by every transport, as iOS LLMStreaming. */
internal suspend fun ModelTransports.events(request: ModelRequest, url: String, body: JsonObject, handle: (String?, JsonObject) -> Unit) {
    val provider = request.provider
    val call = http.newCall(Request.Builder().url(url).apply {
        header("Accept", "text/event-stream")
        request.key?.let { key ->
            when {
                provider.api == WireProtocol.Gemini && provider.auth.kind == AuthKind.ApiKey -> header(provider.auth.header ?: "x-goog-api-key", key)
                provider.auth.kind == AuthKind.ApiKey -> header(provider.auth.header ?: "x-api-key", key)
                else -> header("Authorization", "Bearer $key")
            }
        }
        if (provider.api == WireProtocol.AnthropicMessages) {
            header("anthropic-version", provider.options.version ?: "2023-06-01")
            if (provider.options.beta.isNotEmpty()) header("anthropic-beta", provider.options.beta.joinToString(","))
        }
        provider.options.sessionHeader?.let { header(it, request.sessionId) }
        provider.options.headers.forEach { (name, value) -> header(name, value) }
        ADAPTER_HEADERS[provider.auth.adapter]?.forEach { (name, value) -> header(name, value) }
        post(body.toString().toRequestBody(JSON_MEDIA))
    }.build())
    val response = suspendCancellableCoroutine<Response> { continuation ->
        continuation.invokeOnCancellation { call.cancel() }
        call.enqueue(object : Callback {
            override fun onFailure(call: Call, e: IOException) = continuation.resumeWithException(e)
            override fun onResponse(call: Call, response: Response) = continuation.resume(response)
        })
    }
    withContext(Dispatchers.IO) {
        response.use {
            if (!response.isSuccessful) {
                val body = response.body.string()
                throw ModelFailure(failure(provider, response.code, body), llmFailureKind(response.code, body))
            }
            val source = response.body.source()
            var event: String? = null
            while (true) {
                ensureActive()
                val line = source.readUtf8Line() ?: break
                when {
                    line.startsWith("event:") -> event = line.substring(6).trim()
                    line.startsWith("data:") -> {
                        val data = line.substring(5).trim()
                        if (data == "[DONE]") break
                        (runCatching { Json.parseToJsonElement(data) }.getOrNull() as? JsonObject)?.let { handle(event, it) }
                    }
                    line.isEmpty() -> event = null
                }
            }
        }
    }
}

internal fun ModelTransports.failure(provider: ProviderDefinition, code: Int, body: String): String {
    val parsed = runCatching { Json.parseToJsonElement(body) }.getOrNull() as? JsonObject
    val detail = (parsed?.get("error") as? JsonObject)?.string("message") ?: parsed?.string("error") ?: parsed?.string("message")
    OxLog.warning("model.http.failed", "provider" to provider.id, "status" to code, "message" to detail)
    return "${provider.name} returned HTTP $code" + (detail?.let { ": $it" } ?: "")
}

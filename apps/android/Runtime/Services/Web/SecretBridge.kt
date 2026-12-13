package ai.openox.ox.runtime.services.web

import ai.openox.ox.diagnostics.OxLog
import android.net.Uri
import android.webkit.WebView
import androidx.webkit.JavaScriptReplyProxy
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import kotlinx.coroutines.launch
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.put

object SecretBridge {
    const val channelName = "oxSecret"

    interface Attempt {
        val holdsValues: Boolean
        val caller: String
        val documentID: String

        suspend fun retrieve(reference: JsonElement, host: String): JsonElement

        fun keepRendering(page: BrowserSession)
    }

    internal fun install(view: WebView, page: BrowserSession, pages: BrowserPages) {
        if (!WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)) return
        WebViewCompat.addWebMessageListener(view, channelName, setOf("*")) { _, message, origin, _, reply ->
            val request = message.data?.let { runCatching { Json.parseToJsonElement(it) }.getOrNull() } as? JsonObject ?: return@addWebMessageListener
            pages.scope.launch { answer(reply, request["id"] ?: JsonNull, retrieve(page, request["body"] as? JsonObject, origin)) }
        }
    }

    private suspend fun retrieve(page: BrowserSession, body: JsonObject?, origin: Uri): Result<JsonElement> {
        val attempt = page.secretAttempt ?: return Result.failure(IllegalStateException("No secret is available to this page."))
        if ((body?.get("documentID") as? JsonPrimitive)?.contentOrNull != attempt.documentID) {
            return Result.failure(IllegalStateException("Secret request came from another frame document."))
        }
        if (origin.scheme != "https") return Result.failure(IllegalStateException("Secret retrieval requires a secure origin."))
        val host = origin.host.orEmpty()
        return runCatching {
            attempt.retrieve(body["ref"] ?: JsonNull, host).also {
                SecretRequestGuard.install(page, attempt.caller)
                attempt.keepRendering(page)
            }
        }.onFailure { OxLog.error("SecretBridge.retrieve", it, "caller" to attempt.caller, "host" to host) }
    }

    private fun answer(reply: JavaScriptReplyProxy, id: JsonElement, result: Result<JsonElement>) {
        if (!WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)) return
        reply.postMessage(buildJsonObject {
            put("id", id)
            put("value", result.getOrNull() ?: JsonNull)
            put("error", result.exceptionOrNull()?.message)
        }.toString())
    }
}

package ai.openox.ox.runtime.canvas

import ai.openox.ox.diagnostics.OxLog
import ai.openox.ox.runtime.durable.AgentRuntimeException
import android.net.Uri
import android.webkit.WebView
import androidx.webkit.JavaScriptReplyProxy
import androidx.webkit.WebMessageCompat
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import kotlin.coroutines.cancellation.CancellationException
import kotlinx.coroutines.launch
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.put

class CanvasWebBridge(private val canvas: HTMLView, private val expectedURL: String = DOCUMENT_URL) : WebViewCompat.WebMessageListener {
    override fun onPostMessage(view: WebView, message: WebMessageCompat, sourceOrigin: Uri, isMainFrame: Boolean, replyProxy: JavaScriptReplyProxy) {
        val url = view.url
        val data = message.data
        canvas.scope.launch {
            var requestID: JsonElement = JsonNull
            val reply = try {
                val body = data?.takeIf { it.length <= MAX_MESSAGE_CHARS }?.let { runCatching { Json.parseToJsonElement(it) }.getOrNull() } as? JsonObject
                requestID = body?.get("requestID") ?: JsonNull
                val function = (body?.get("function") as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull
                val arguments = body?.get("arguments") as? JsonObject
                if (!isMainFrame || url == null || !isDocumentURL(url, expectedURL) || body == null ||
                    (body["documentID"] as? JsonPrimitive)?.contentOrNull != canvas.id.toString().uppercase() || function == null || arguments == null
                ) {
                    throw AgentRuntimeException("Invalid HTML service request")
                }
                if (arguments.toString().toByteArray().size > 1_048_576) throw AgentRuntimeException("HTML request exceeds 1 MiB")
                val result = canvas.call(function, arguments)
                buildJsonObject {
                    put("ok", true)
                    put("value", result ?: JsonNull)
                    put("requestID", requestID)
                }
            } catch (error: CancellationException) {
                throw error
            } catch (error: Exception) {
                OxLog.error("Canvas.bridge", error, "outcome" to "rejected", "caller" to canvas.id)
                buildJsonObject {
                    put("ok", false)
                    put("error", error.message ?: "Service operation failed")
                    put("requestID", requestID)
                }
            }
            if (WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)) replyProxy.postMessage(reply.toString())
        }
    }

    companion object {
        const val NAME = "oxCanvas"
        const val DOCUMENT_URL = "ox-artifact:///"
        private const val MAX_MESSAGE_CHARS = 2 * 1_048_576

        fun isDocumentURL(url: String, expected: String = DOCUMENT_URL): Boolean = url == "about:blank" || url.substringBefore('#') == expected

        fun install(view: WebView, canvas: HTMLView, script: String): Boolean {
            if (WebViewFeature.isFeatureSupported(WebViewFeature.DOCUMENT_START_SCRIPT)) {
                if (WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)) {
                    WebViewCompat.addWebMessageListener(view, NAME, setOf("*"), CanvasWebBridge(canvas))
                    WebViewCompat.addDocumentStartJavaScript(view, script, setOf("*"))
                    OxLog.info("Canvas.bridge", "outcome" to "installed", "caller" to canvas.id)
                    return true
                }
            }
            OxLog.warning("Canvas.bridge", "outcome" to "unsupported", "caller" to canvas.id)
            return false
        }
    }
}

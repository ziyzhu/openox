package ai.openox.ox.runtime.services.web.publicweb

import android.net.Uri
import android.webkit.WebView
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject

interface WebViewBridge {
    val channelName: String
    val js: String

    fun handle(message: JsonObject, tag: String)
}

object WebViewBridges {
    val all: List<WebViewBridge> = listOf(ConsoleBridge, NetworkBridge)
}

fun installBridgeHandlers(view: WebView, handler: (WebViewBridge, JsonObject, Uri) -> Unit) {
    if (!WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)) return
    WebViewBridges.all.forEach { bridge ->
        WebViewCompat.addWebMessageListener(view, bridge.channelName, setOf("*")) { _, message, origin, _, _ ->
            val body = message.data?.let { runCatching { Json.parseToJsonElement(it) }.getOrNull() } as? JsonObject ?: return@addWebMessageListener
            handler(bridge, body, origin)
        }
    }
}

fun addBridgeUserScripts(view: WebView) {
    if (!WebViewFeature.isFeatureSupported(WebViewFeature.DOCUMENT_START_SCRIPT)) return
    WebViewBridges.all.forEach { WebViewCompat.addDocumentStartJavaScript(view, it.js, setOf("*")) }
}

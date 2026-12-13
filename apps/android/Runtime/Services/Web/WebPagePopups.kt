package ai.openox.ox.runtime.services.web

import ai.openox.ox.diagnostics.LogPrivacy
import ai.openox.ox.diagnostics.OxLog
import android.annotation.SuppressLint
import android.content.MutableContextWrapper
import android.graphics.Bitmap
import android.os.Message
import android.view.ViewGroup
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebView
import android.webkit.WebViewClient
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.update
import kotlinx.serialization.json.JsonPrimitive

class WebPagePopups {
    enum class Installation(val rawValue: String) { Installed("installed"), Pending("pending"), Unsupported("unsupported") }

    class Popup internal constructor(val view: WebView, val context: MutableContextWrapper, val opener: String)

    private val open = MutableStateFlow<List<Popup>>(emptyList())
    val windows: StateFlow<List<Popup>> = open

    fun install(pages: BrowserPages, page: BrowserSession): Installation =
        if (pages.handoff.value?.servicePage === page) Installation.Installed else Installation.Unsupported

    @SuppressLint("SetJavaScriptEnabled")
    fun open(pages: BrowserPages, page: BrowserSession, resultMsg: Message): Boolean {
        val installation = install(pages, page)
        val context = MutableContextWrapper(pages.application)
        val popup = WebView(context)
        pages.websiteData.makePageConfiguration(popup)
        popup.settings.javaScriptEnabled = true
        popup.settings.domStorageEnabled = true
        popup.settings.allowFileAccess = false
        popup.settings.allowContentAccess = false
        if (installation == Installation.Installed) {
            popup.webViewClient = WindowClient()
            popup.webChromeClient = object : WebChromeClient() {
                override fun onCloseWindow(window: WebView) {
                    OxLog.info("WebPagePopups.close", "reason" to "script", "host" to (window.url?.toHostOrPlaceholder() ?: "?"))
                    close(window)
                }
            }
            open.update { it + Popup(popup, context, page.id) }
            page.events.append("popup", mapOf("url" to JsonPrimitive(""), "disposition" to JsonPrimitive("window")))
            OxLog.info("WebPagePopups.open", "status" to "presented", "open" to open.value.size)
        } else {
            popup.webViewClient = SamePageClient(pages, page)
        }
        (resultMsg.obj as WebView.WebViewTransport).webView = popup
        resultMsg.sendToTarget()
        return true
    }

    fun closeFromUser(popup: Popup) {
        if (!remove(popup.view)) return
        OxLog.info("WebPagePopups.close", "reason" to "user")
        popup.view.stopLoading()
        popup.view.evaluateJavascript("window.close()", null)
        destroy(popup.view)
    }

    fun closeAll(page: BrowserSession) {
        open.value.filter { it.opener == page.id }.forEach { close(it.view) }
    }

    private fun close(view: WebView) {
        if (!remove(view)) return
        view.stopLoading()
        destroy(view)
    }

    private fun remove(view: WebView): Boolean {
        val present = open.value.any { it.view === view }
        open.update { list -> list.filterNot { it.view === view } }
        return present
    }

    private fun destroy(view: WebView) {
        (view.parent as? ViewGroup)?.removeView(view)
        view.destroy()
    }

    private inner class WindowClient : WebViewClient() {
        override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
            if (!request.isForMainFrame || BrowserNavigation.allowsServiceNavigation(request.url.toString())) return false
            OxLog.warning("WebPagePopups.open", "status" to "rejected", "scheme" to (request.url.scheme ?: "none"))
            close(view)
            return true
        }
    }

    private class SamePageClient(private val pages: BrowserPages, private val page: BrowserSession) : WebViewClient() {
        private var handled = false

        override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
            redirect(view, request.url.toString())
            return true
        }

        override fun onPageStarted(view: WebView, url: String?, favicon: Bitmap?) {
            url?.takeIf { it != "about:blank" }?.let { redirect(view, it) }
        }

        private fun redirect(view: WebView, url: String) {
            if (handled) return
            handled = true
            view.stopLoading()
            view.post { view.destroy() }
            if (!pages.store.contains(page)) return
            if (!BrowserNavigation.allowsServiceNavigation(url)) {
                OxLog.warning("WebPagePopups.open", "status" to "rejected", "scheme" to url.substringBefore(':'))
                return
            }
            OxLog.info("Service.navigation", "outcome" to "popup-request", "session" to page.logLabel, "url" to LogPrivacy.url(url), "disposition" to "samePage")
            page.events.append("popup", mapOf("url" to JsonPrimitive(LogPrivacy.url(url)), "disposition" to JsonPrimitive("samePage")))
            page.view.loadUrl(url)
        }
    }
}

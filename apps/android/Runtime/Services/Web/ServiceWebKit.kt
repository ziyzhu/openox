package ai.openox.ox.runtime.services.web

import ai.openox.ox.diagnostics.LogPrivacy
import ai.openox.ox.diagnostics.OxLog
import ai.openox.ox.runtime.services.web.publicweb.addBridgeUserScripts
import ai.openox.ox.runtime.services.web.publicweb.installBridgeHandlers
import android.annotation.SuppressLint
import android.content.MutableContextWrapper
import android.graphics.Bitmap
import android.net.http.SslError
import android.os.Message
import android.webkit.JsPromptResult
import android.webkit.JsResult
import android.webkit.RenderProcessGoneDetail
import android.webkit.SslErrorHandler
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.core.net.toUri
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import java.io.ByteArrayInputStream
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonPrimitive

@SuppressLint("SetJavaScriptEnabled")
internal fun BrowserPages.makeSession(owner: Int, purpose: BrowserSessionStore.Purpose, networkContent: BrowserEventLog.NetworkContent, reusing: String? = null): BrowserSession {
    val context = MutableContextWrapper(application)
    val view = WebView(context)
    websiteData.makePageConfiguration(view)
    val page = reusing?.let { BrowserSession(owner, purpose, context, view, it) } ?: BrowserSession(owner, purpose, context, view)
    page.events.networkContent = networkContent
    page.events.enabled = true
    view.settings.apply {
        javaScriptEnabled = true
        domStorageEnabled = true
        allowFileAccess = false
        allowContentAccess = false
        mediaPlaybackRequiresUserGesture = true
        mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
        setSupportMultipleWindows(true)
    }
    view.layout(0, 0, VIEW_WIDTH, VIEW_HEIGHT)
    view.webViewClient = NavigationDecider(this, page)
    view.webChromeClient = DialogPresenter(this, page)
    view.setDownloadListener { url, userAgent, contentDisposition, mimeType, contentLength ->
        download(page, BrowserDownloads.Request(url, userAgent, contentDisposition, mimeType, contentLength))
    }
    if (WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)) {
        WebViewCompat.addWebMessageListener(view, BrowserEventLog.CHANNEL, setOf("*")) { _, message, origin, _, _ ->
            val host = origin.host.orEmpty()
            page.events.receive(message.data.orEmpty(), origin.takeIf { host.isNotEmpty() }?.let { "${it.scheme}://$host${if (it.port > 0) ":${it.port}" else ""}" }, host.ifEmpty { null }?.let(ServiceWebsiteDataCoordinator::site))
        }
        WebViewCompat.addWebMessageListener(view, EVALUATION_CHANNEL, setOf("*")) { _, message, _, isMainFrame, _ ->
            message.data?.takeIf { isMainFrame }?.let(page::receiveEvaluationReply)
        }
        installBridgeHandlers(view) { bridge, message, origin ->
            val tag = origin.host.orEmpty().ifEmpty { "?" }
            if (page.usesService(tag)) bridge.handle(message, tag)
        }
        LoginCapture.installChannels(view, page)
        SecretBridge.install(view, page, this)
    }
    if (WebViewFeature.isFeatureSupported(WebViewFeature.DOCUMENT_START_SCRIPT)) {
        WebViewCompat.addDocumentStartJavaScript(view, FrameTarget.frameIdentityScript, setOf("*"))
        page.eventScript = WebViewCompat.addDocumentStartJavaScript(view, page.events.script, setOf("*"))
        addBridgeUserScripts(view)
    }
    OxLog.info("BrowserSession.created", "session" to page.logLabel)
    return page
}

private class NavigationDecider(private val pages: BrowserPages, private val page: BrowserSession) : WebViewClient() {
    override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
        val url = request.url.toString()
        val scheme = request.url.scheme?.lowercase()
        if (!request.isForMainFrame) {
            val allowed = scheme in setOf("https", "data", "blob", "about")
            if (!allowed) OxLog.error("Service.navigation", "outcome" to "rejected-frame", "url" to LogPrivacy.url(url))
            return !allowed
        }
        if (!BrowserNavigation.allowsServiceNavigation(url, page.userHost)) {
            reject(url, scheme)
            return true
        }
        if (request.isRedirect) pages.receive(NavigationEvent.Redirected, page)
        OxLog.info("Service.navigation", "outcome" to "allowed", "session" to page.logLabel, "url" to LogPrivacy.url(url))
        return false
    }

    override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest): WebResourceResponse? {
        val url = request.url.toString()
        if (request.isForMainFrame && request.url.scheme == "https" && !runBlocking { BrowserNavigation.resolvesServiceNavigation(url, page.userHost) }) {
            pages.scope.launch { reject(url, "https") }
            return blocked()
        }
        return if (SecretRequestGuard.blocks(page, request)) blocked() else null
    }

    private fun reject(url: String, scheme: String?) {
        val label = scheme?.uppercase() ?: "unsupported"
        val failure = if (label == "HTTPS") "Browser blocked navigation to a private-network, unresolvable, or unsupported HTTPS destination; Browser loads public hosts, Tailscale .ts.net hosts, and private hosts the person opened directly"
        else "Browser blocked navigation to an unsupported $label destination; Browser only loads public HTTPS destinations"
        if (pages.store.contains(page)) page.navigationFailure = failure
        OxLog.error("Service.navigation", "outcome" to "rejected", "session" to page.logLabel, "url" to LogPrivacy.url(url))
        if (page.navigationPhase.load != null) pages.receive(NavigationEvent.Failed(failure), page)
    }

    private fun blocked() = WebResourceResponse("text/plain", "utf-8", 403, "Forbidden", emptyMap(), ByteArrayInputStream(ByteArray(0)))

    override fun onPageStarted(view: WebView, url: String?, favicon: Bitmap?) = pages.receive(NavigationEvent.Started, page)

    override fun doUpdateVisitedHistory(view: WebView, url: String?, isReload: Boolean) {
        pages.receive(NavigationEvent.Committed, page)
        page.publishChrome()
    }

    override fun onPageFinished(view: WebView, url: String?) {
        url?.let { pages.receive(NavigationEvent.Finished(it), page) }
    }

    override fun onReceivedHttpError(view: WebView, request: WebResourceRequest, errorResponse: WebResourceResponse) {
        if (request.isForMainFrame) page.events.append("response", mapOf(
            "resourceType" to JsonPrimitive("document"), "method" to JsonPrimitive(request.method), "url" to JsonPrimitive(request.url.toString()),
            "status" to JsonPrimitive(errorResponse.statusCode),
        ))
    }

    override fun onReceivedError(view: WebView, request: WebResourceRequest, error: WebResourceError) {
        if (request.isForMainFrame) pages.receive(NavigationEvent.Failed(error.description?.toString() ?: "network error"), page)
    }

    @SuppressLint("WebViewClientOnReceivedSslError")
    override fun onReceivedSslError(view: WebView, handler: SslErrorHandler, error: SslError) {
        handler.cancel()
        pages.receive(NavigationEvent.Failed("the site's certificate is not trusted"), page)
    }

    override fun onRenderProcessGone(view: WebView, detail: RenderProcessGoneDetail): Boolean {
        OxLog.warning("browser.renderer.gone", "page" to page.logLabel, "crashed" to detail.didCrash())
        pages.receive(NavigationEvent.WebContentProcessTerminated, page)
        pages.close(page, EvalError.navigationFailed("web content process terminated"))
        return true
    }
}

private class DialogPresenter(private val pages: BrowserPages, private val page: BrowserSession) : WebChromeClient() {
    private val presented: Boolean get() = runCatching { pages.actionScheduler.requireNoPresentation(page) }.isFailure

    override fun onProgressChanged(view: WebView, newProgress: Int) = page.publishChrome()

    override fun onJsAlert(view: WebView, url: String?, message: String?, result: JsResult): Boolean = record(result, "alert", url, message)

    override fun onJsConfirm(view: WebView, url: String?, message: String?, result: JsResult): Boolean = record(result, "confirm", url, message)

    override fun onJsPrompt(view: WebView, url: String?, message: String?, defaultValue: String?, result: JsPromptResult): Boolean =
        record(result, "prompt", url, message, defaultValue)

    private fun record(result: JsResult, type: String, url: String?, message: String?, defaultValue: String? = null): Boolean {
        if (!page.events.enabled) return false
        if (presented) {
            OxLog.info("BrowserSession.dialog", "session" to page.logLabel, "type" to type, "disposition" to "user")
            return false
        }
        val limit = BrowserPages.MAXIMUM_DIALOG_MESSAGE_CHARACTERS
        val origin = url?.toUri()?.let { "${it.scheme}://${it.host}${if (it.port > 0) ":${it.port}" else ""}" }
        page.events.append("dialog", mapOf<String, JsonElement>(
            "type" to JsonPrimitive(type),
            "message" to JsonPrimitive(LogPrivacy.text(message.orEmpty().take(limit), limit)),
            "defaultValue" to (defaultValue?.take(limit)?.let(::JsonPrimitive) ?: JsonNull),
            "origin" to (origin?.let(::JsonPrimitive) ?: JsonNull),
            "disposition" to JsonPrimitive("dismissed"),
        ))
        result.cancel()
        return true
    }

    override fun onShowFileChooser(view: WebView, callback: ValueCallback<Array<android.net.Uri>>, params: FileChooserParams): Boolean {
        if (!page.events.enabled || presented) return false
        page.events.append("filechooser", mapOf("isMultiple" to JsonPrimitive(params.mode == FileChooserParams.MODE_OPEN_MULTIPLE), "disposition" to JsonPrimitive("cancelled")))
        callback.onReceiveValue(null)
        return true
    }

    override fun onCreateWindow(view: WebView, isDialog: Boolean, isUserGesture: Boolean, resultMsg: Message): Boolean =
        pages.popups.open(pages, page, resultMsg)
}

private fun BrowserPages.download(page: BrowserSession, request: BrowserDownloads.Request) {
    val preparation = downloads.prepare(page) { report -> recordDownload(page, report) }
    OxLog.info("Service.navigation", "outcome" to "download", "session" to page.logLabel, "preparation" to preparation.rawValue)
    if (preparation == BrowserDownloads.Preparation.Ready) downloads.start(page, request, websiteData.cookieManager())
    else page.events.append("download", mapOf(
        "url" to JsonPrimitive(LogPrivacy.url(request.url)),
        "suggestedFilename" to JsonPrimitive(""),
        "disposition" to JsonPrimitive("rejected"),
        "failure" to JsonPrimitive(
            if (preparation == BrowserDownloads.Preparation.NoConversation) "Downloads are saved to the conversation that owns the page; this page has none."
            else "Downloads are unavailable in this browser.",
        ),
    ))
    receive(NavigationEvent.BecameDownload, page)
}

private fun recordDownload(page: BrowserSession, report: BrowserDownloads.Report) {
    val fields: Map<String, JsonElement> = when (report) {
        is BrowserDownloads.Report.Started -> mapOf(
            "downloadId" to JsonPrimitive(report.id), "url" to JsonPrimitive(LogPrivacy.url(report.url.orEmpty())),
            "suggestedFilename" to JsonPrimitive(report.suggestedFilename), "disposition" to JsonPrimitive("started"),
        )
        is BrowserDownloads.Report.Saved -> mapOf(
            "downloadId" to JsonPrimitive(report.id), "suggestedFilename" to JsonPrimitive(report.file),
            "file" to JsonPrimitive(report.file), "bytes" to JsonPrimitive(report.bytes), "disposition" to JsonPrimitive("saved"),
        )
        is BrowserDownloads.Report.Failed -> mapOf(
            "downloadId" to JsonPrimitive(report.id), "suggestedFilename" to JsonPrimitive(report.suggestedFilename),
            "failure" to JsonPrimitive(report.reason), "disposition" to JsonPrimitive("failed"),
        )
        is BrowserDownloads.Report.Cancelled -> mapOf(
            "downloadId" to JsonPrimitive(report.id), "suggestedFilename" to JsonPrimitive(report.suggestedFilename), "disposition" to JsonPrimitive("cancelled"),
        )
    }
    page.events.append("download", fields)
}

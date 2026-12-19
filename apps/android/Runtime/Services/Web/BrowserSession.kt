package ai.openox.ox.runtime.services.web

import ai.openox.ox.diagnostics.OxLog
import ai.openox.ox.runtime.vm.OxFunctionError
import android.content.Context
import android.content.MutableContextWrapper
import android.os.Looper
import android.view.ViewGroup
import android.webkit.WebView
import androidx.webkit.ScriptHandler
import androidx.webkit.WebViewFeature
import java.time.Instant
import java.util.UUID
import kotlin.coroutines.cancellation.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.MainScope
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.addJsonObject
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import okhttp3.HttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull

class BrowserSession internal constructor(
    val scopeID: Int,
    val purpose: BrowserSessionStore.Purpose,
    internal val context: MutableContextWrapper,
    internal val view: WebView,
    val id: String = UUID.randomUUID().toString().uppercase(),
) {
    class Invocation(val domain: String, val actionID: String, val startedAt: Long = System.currentTimeMillis())

    class InitScript(val domains: List<String>, val source: String, val handle: ScriptHandler)

    val logLabel: String get() = id.take(8)
    val events = BrowserEventLog(logLabel)
    var userHost: String? = null
    var lastActiveAt = System.currentTimeMillis()
    var isOpen = true
        private set
    internal var eventScript: ScriptHandler? = null
    internal var initScript: InitScript? = null
    internal var lastInvocation: Invocation? = null
    internal var loginCapture: LoginCapture? = null
    internal var secretAttempt: SecretBridge.Attempt? = null
    internal var navigationGeneration = 0
    internal var finishedNavigationGeneration = 0
    internal var navigationStartedAt: Long? = null
    internal var navigationPhase: NavigationPhase = NavigationPhase.Unavailable("new")
        set(value) {
            field = value
            publishChrome()
        }
    internal var navigationFailure: String? = null
    internal val navigationWaiters = HashMap<String, CompletableDeferred<Unit>>()
    internal val finishedNavigations = MutableSharedFlow<String>(extraBufferCapacity = 16)
    internal val pendingEvaluations = HashMap<String, CompletableDeferred<JsonElement>>()
    internal var frameTargets: Map<String, FrameTarget> = emptyMap()
    internal val observedDocuments = HashMap<String, String>()
    internal var omittedFrames = 0
    internal val serviceDomains = mutableSetOf<String>()

    val url: String? get() = view.url
    val isReady: Boolean get() = navigationPhase is NavigationPhase.Ready
    val isLoading: Boolean get() = navigationPhase.load != null

    data class Chrome(val url: String?, val isLoading: Boolean, val progress: Float, val canGoBack: Boolean, val canGoForward: Boolean)

    private val chromeState = MutableStateFlow(Chrome(null, false, 0f, false, false))
    val chrome: StateFlow<Chrome> = chromeState

    internal fun publishChrome() {
        if (Looper.myLooper() != Looper.getMainLooper()) {
            view.post { publishChrome() }
            return
        }
        chromeState.value = Chrome(view.url, isLoading, view.progress / 100f, view.canGoBack(), view.canGoForward())
    }

    fun usesService(host: String): Boolean = serviceDomains.any { host == it || host.endsWith(".$it") }

    internal fun finishEvaluation(id: String, result: Result<JsonElement>) {
        val pending = pendingEvaluations.remove(id) ?: return
        result.fold(pending::complete, pending::completeExceptionally)
    }

    internal fun interruptEvaluations(error: Throwable) {
        pendingEvaluations.keys.toList().forEach { finishEvaluation(it, Result.failure(error)) }
    }

    internal fun setEventRecording(paused: Boolean) {
        if (!events.enabled || events.paused == paused) return
        events.setPaused(paused)
        view.evaluateJavascript("(() => { ${BrowserEventLog.pauseScript(paused)} })()", null)
    }

    internal fun close(error: Throwable) {
        if (!isOpen) return
        view.stopLoading()
        isOpen = false
        events.close()
        interruptEvaluations(error)
        navigationWaiters.values.forEach { it.completeExceptionally(error) }
        navigationWaiters.clear()
        (view.parent as? ViewGroup)?.removeView(view)
        view.destroy()
        OxLog.info("BrowserSession.closed", "session" to logLabel)
    }
}

class BrowserPages private constructor(internal val application: Context) {
    internal val scope = MainScope()
    internal val store = BrowserSessionStore()
    internal val actionScheduler = ServiceActionScheduler(this)
    internal val websiteData = ServiceWebsiteDataCoordinator(application)
    internal val downloads = BrowserDownloads(application, scope)
    internal val popups = WebPagePopups()
    internal val handoff = MutableStateFlow<ServiceHandoffSession?>(null)
    private var expiry: Job? = null

    val presentation: StateFlow<ServiceHandoffSession?> = handoff
    val downloadActivity: StateFlow<Map<String, List<BrowserDownloads.Item>>> get() = downloads.activity
    val popupWindows: StateFlow<List<WebPagePopups.Popup>> get() = popups.windows

    fun cancelDownload(item: BrowserDownloads.Item) = downloads.cancel(item)

    fun closePopup(popup: WebPagePopups.Popup) = popups.closeFromUser(popup)

    suspend fun open(
        owner: Int,
        url: String,
        networkContent: BrowserEventLog.NetworkContent = BrowserEventLog.NetworkContent.Omit,
        purpose: BrowserSessionStore.Purpose = BrowserSessionStore.Purpose.Browser,
        userHost: String? = null,
        reusing: String? = null,
    ): JsonObject {
        val address = destination(url, userHost)
        return withContext(Dispatchers.Main.immediate) {
            if (!WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)) {
                throw OxFunctionError("unavailable", "This device's WebView is too old for the Browser; update Android System WebView")
            }
            store.reclaimable(actionScheduler::isIdle)?.let { oldest ->
                OxLog.info("BrowserSession.reclaim", "session" to oldest.logLabel, "scope" to oldest.scopeID, "lastActiveAt" to Instant.ofEpochMilli(oldest.lastActiveAt).toString())
                close(oldest, EvalError.notActive())
            }
            val page = makeSession(owner, purpose, networkContent, reusing)
            page.userHost = userHost
            store.register(page)
            OxLog.info("BrowserSession.open", "purpose" to purpose.logLabel, "session" to page.logLabel, "host" to address.host, "resident" to store.sessions.size)
            scheduleExpiry()
            try {
                val landed = performNavigation(page, NavigationCommand.Load(address.toString()), "load", NAVIGATION_MS)
                if (landed == null || !store.contains(page) || !page.isReady) {
                    val error = page.navigationFailure?.let(EvalError::navigationFailed) ?: EvalError.notReady()
                    close(page, error)
                    throw error
                }
                val main = discoverFrames(page).firstOrNull { it.isMainFrame } ?: throw OxFunctionError("frame_unavailable", "The page loaded without an inspectable document")
                page.observe(main)
                page.lastActiveAt = System.currentTimeMillis()
                buildJsonObject {
                    put("pageId", page.id)
                    put("mainFrameId", main.id)
                }
            } catch (error: CancellationException) {
                close(page, error)
                throw error
            }
        }
    }

    private suspend fun livePage(owner: Int, pageId: String): BrowserSession {
        val dormant = withContext(Dispatchers.Main.immediate) { store.dormantPage(pageId, owner)?.also { store.forget(it.id) } }
        if (dormant != null) {
            val started = System.currentTimeMillis()
            open(owner, dormant.url, dormant.networkContent, userHost = dormant.userHost, reusing = dormant.id)
            OxLog.info("Browser.wake", "owner" to owner, "page" to dormant.id.take(8), "dormantSeconds" to (started - dormant.lastActiveAt) / 1000, "ms" to System.currentTimeMillis() - started)
        }
        return withContext(Dispatchers.Main.immediate) { store.requirePage(pageId, owner) }
    }

    internal suspend fun wake(owner: Int, pageOrFrameId: String) {
        livePage(owner, FrameTarget.pageID(pageOrFrameId) ?: pageOrFrameId)
    }

    private fun scheduleExpiry() {
        if (expiry?.isActive == true) return
        expiry = scope.launch {
            while (true) {
                val next = store.nextExpiry(actionScheduler::isIdle) ?: break
                delay((next - System.currentTimeMillis()).coerceAtLeast(1_000L))
                store.expired(System.currentTimeMillis(), actionScheduler::isIdle).forEach { page ->
                    val dormant = store.suspend(page)
                    OxLog.info("BrowserSession.expire", "session" to page.logLabel, "scope" to page.scopeID, "idleSeconds" to (System.currentTimeMillis() - page.lastActiveAt) / 1000, "dormant" to dormant)
                    close(page)
                }
            }
        }
    }

    suspend fun frames(owner: Int, pageId: String): List<FrameTarget> {
        val page = livePage(owner, pageId)
        return withContext(Dispatchers.Main.immediate) { discoverFrames(page).onEach(page::observe) }
    }

    suspend fun generation(owner: Int, pageId: String): Int? = withContext(Dispatchers.Main.immediate) {
        store.sessions.firstOrNull { it.id == pageId && it.scopeID == owner && it.isReady }?.navigationGeneration
    }

    suspend fun frame(owner: Int, frameId: String): FrameTarget {
        wake(owner, frameId)
        return withContext(Dispatchers.Main.immediate) { requireFrame(store.requireFramePage(frameId, owner), frameId) }
    }

    suspend fun evaluate(owner: Int, frameId: String, script: String, timeoutMs: Long = EVALUATE_MS): JsonElement {
        wake(owner, frameId)
        return withContext(Dispatchers.Main.immediate) {
            val page = store.requireFramePage(frameId, owner)
            val target = requireFrame(page, frameId)
            actionScheduler.schedule(page, "ox.web.browser.evaluate") { evalOnce(it, target.guarded(script), timeoutMs) }
        }
    }

    suspend fun pageSite(owner: Int, pageId: String): String? {
        val page = livePage(owner, pageId)
        return withContext(Dispatchers.Main.immediate) { page.url?.toHttpUrlOrNull()?.host?.let(ServiceWebsiteDataCoordinator::site) }
    }

    suspend fun close(owner: Int, pageId: String): Boolean = withContext(Dispatchers.Main.immediate) {
        store.dormantPage(pageId, owner)?.let {
            store.forget(it.id)
            return@withContext true
        }
        val page = store.requirePage(pageId, owner)
        if (!actionScheduler.isIdle(page)) throw OxFunctionError("busy", "The page is busy or waiting for the user")
        close(page)
        true
    }

    suspend fun release(owner: Int) = withContext(Dispatchers.Main.immediate) {
        store.sessions.filter { it.scopeID == owner }.forEach { close(it) }
        store.forgetScope(owner)
    }

    suspend fun list(owner: Int): JsonArray = withContext(Dispatchers.Main.immediate) {
        buildJsonArray {
            store.sessions.sortedWith(compareBy({ it.lastActiveAt }, { it.id })).forEach { page ->
                val mine = page.scopeID == owner
                addJsonObject {
                    put("pageId", page.id)
                    put("url", if (mine) page.url else page.url?.toHttpUrlOrNull()?.let { "${it.scheme}://${it.host}" })
                    put("title", if (mine) page.view.title.orEmpty() else "")
                    put("isLoading", page.isLoading)
                    put("busy", !actionScheduler.isIdle(page))
                    put("owned", mine)
                    put("dormant", false)
                    put("lastActiveAt", Instant.ofEpochMilli(page.lastActiveAt).toString())
                }
            }
            store.dormantPages.filter { it.scopeID == owner }.sortedWith(compareBy({ it.lastActiveAt }, { it.id })).forEach { page ->
                addJsonObject {
                    put("pageId", page.id)
                    put("url", page.url)
                    put("title", "")
                    put("isLoading", false)
                    put("busy", false)
                    put("owned", true)
                    put("dormant", true)
                    put("lastActiveAt", Instant.ofEpochMilli(page.lastActiveAt).toString())
                }
            }
        }
    }

    internal fun close(page: BrowserSession, error: Throwable = EvalError.notActive()) {
        if (!store.remove(page)) return
        handoff.value?.takeIf { it.servicePage === page }?.cancel()
        popups.closeAll(page)
        actionScheduler.discard(page, error)
        transitionNavigation(NavigationEvent.Terminated(error), page)
        SecretRequestGuard.remove(page)
        page.close(error)
        OxLog.info("BrowserSession.close", "purpose" to page.purpose.logLabel, "session" to page.logLabel, "resident" to store.sessions.size)
    }

    internal suspend fun destination(url: String, userHost: String? = null): HttpUrl {
        val address = url.toHttpUrlOrNull()?.takeIf { it.isHttps } ?: throw OxFunctionError("invalid_argument", "Provide an absolute public HTTPS URL")
        if (!BrowserNavigation.resolvesServiceNavigation(address.toString(), userHost)) {
            throw EvalError.navigationFailed("Could not open ${address.host}: it does not resolve to a public address")
        }
        return address
    }

    companion object {
        const val NAVIGATION_MS = 15_000L
        const val EVALUATE_MS = 30_000L
        const val MAXIMUM_DIALOG_MESSAGE_CHARACTERS = 1_000

        @Volatile
        private var instance: BrowserPages? = null

        fun get(context: Context): BrowserPages = instance ?: synchronized(this) {
            instance ?: BrowserPages(context.applicationContext).also { instance = it }
        }
    }
}

package ai.openox.ox.runtime.services.web

import ai.openox.ox.diagnostics.OxLog
import ai.openox.ox.runtime.vm.OxFunctionError
import android.graphics.Bitmap
import android.view.View
import android.view.ViewGroup
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import java.io.File
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonObject
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull

class BrowserApproval internal constructor(val generation: Int, val site: String?)

internal fun BrowserPages.inspectionPage(owner: Int, pageId: String): BrowserSession {
    val page = store.requirePage(pageId, owner)
    if (page.secretAttempt?.holdsValues == true) {
        throw OxFunctionError("page_locked", "This page holds a saved secret during a login. Wait for the login to finish before inspecting the page.")
    }
    return page
}

suspend fun BrowserPages.approval(owner: Int, pageId: String): BrowserApproval = withContext(Dispatchers.Main.immediate) {
    val page = inspectionPage(owner, pageId)
    BrowserApproval(page.navigationGeneration, siteOf(page))
}

private fun siteOf(page: BrowserSession): String? = page.url?.toHttpUrlOrNull()?.host?.takeIf(String::isNotEmpty)?.let(ServiceWebsiteDataCoordinator::site)

private fun requireUnchanged(page: BrowserSession, approval: BrowserApproval) {
    if (page.navigationGeneration != approval.generation || siteOf(page) != approval.site) throw EvalError.contextInvalidated()
}

suspend fun BrowserPages.navigate(owner: Int, pageId: String, url: String): JsonObject {
    val userHost = withContext(Dispatchers.Main.immediate) { inspectionPage(owner, pageId).userHost }
    val address = destination(url, userHost)
    return withContext(Dispatchers.Main.immediate) {
        val page = inspectionPage(owner, pageId)
        val landed = navigate(page, address.toString()) ?: throw EvalError.navigationFailed(page.navigationFailure ?: "Browser did not complete the navigation")
        buildJsonObject { put("url", landed) }
    }
}

suspend fun BrowserPages.reload(owner: Int, pageId: String, fromOrigin: Boolean): JsonObject = withContext(Dispatchers.Main.immediate) {
    buildJsonObject { put("url", reload(inspectionPage(owner, pageId), fromOrigin)) }
}

suspend fun BrowserPages.travel(owner: Int, pageId: String, forward: Boolean): JsonObject = withContext(Dispatchers.Main.immediate) {
    val page = inspectionPage(owner, pageId)
    val possible = if (forward) page.view.canGoForward() else page.view.canGoBack()
    val landed = if (!possible) null else if (forward) goForward(page) else goBack(page)
    buildJsonObject {
        put("navigated", landed != null)
        put("url", landed ?: page.url)
    }
}

suspend fun BrowserPages.waitForURL(owner: Int, pageId: String, pattern: String?, timeoutMs: Long): JsonObject = withContext(Dispatchers.Main.immediate) {
    val page = inspectionPage(owner, pageId)
    val matches = { url: String? -> pattern?.let { urlMatches(url, it) } ?: true }
    val current = page.url
    val result = if (pattern != null && !page.isLoading && matches(current)) current else {
        withTimeoutOrNull(timeoutMs) { page.finishedNavigations.first { matches(it) } } ?: throw OxFunctionError("timeout", "ox.web.browser.waitForURL timed out.")
    }
    OxLog.info("Browser.waitForURL", "owner" to owner, "host" to (result?.toHostOrPlaceholder() ?: "?"), "pattern" to (pattern != null))
    buildJsonObject { put("url", result) }
}

fun urlMatches(url: String?, pattern: String): Boolean {
    val value = url ?: return false
    val parts = pattern.split("*")
    if (parts.size <= 1) return value == pattern
    if (!value.startsWith(parts.first()) || !value.endsWith(parts.last())) return false
    var remainder = value.drop(parts.first().length)
    for (part in parts.drop(1).dropLast(1).filter(String::isNotEmpty)) {
        val index = remainder.indexOf(part).takeIf { it >= 0 } ?: return false
        remainder = remainder.substring(index + part.length)
    }
    return remainder.length >= parts.last().length
}

suspend fun BrowserPages.snapshot(owner: Int, frameId: String, selector: String?): JsonObject = withContext(Dispatchers.Main.immediate) {
    val page = store.requireFramePage(frameId, owner)
    if (page.secretAttempt?.holdsValues == true) throw EvalError.notReady()
    val generation = page.navigationGeneration
    val target = requireFrame(page, frameId)
    val script = BrowserPageState.script(selector)
    val document = actionScheduler.schedule(page, "ox.web.browser.snapshot") { evalOnce(it, target.guarded(script), SNAPSHOT_MS) }
    if (!store.contains(page) || page.navigationGeneration != generation) throw EvalError.contextInvalidated()
    page.observe(target)
    OxLog.info("Browser.state", "owner" to owner, "page" to page.logLabel, "generation" to generation, "frames" to page.frameTargets.size)
    buildJsonObject {
        put("pageID", page.id)
        put("navigationGeneration", page.navigationGeneration)
        put("url", page.url)
        put("title", page.view.title.orEmpty())
        put("estimatedProgress", page.view.progress / 100.0)
        put("isLoading", page.isLoading)
        put("hasOnlySecureContent", page.url?.startsWith("https://") == true)
        put("isBlockedByScreenTime", false)
        put("fullscreenState", "notInFullscreen")
        put("frameId", frameId)
        put("document", document)
    }
}

suspend fun BrowserPages.screenshot(owner: Int, pageId: String, approval: BrowserApproval): Pair<String?, Bitmap> = export(owner, pageId, "screenshot", approval) { page ->
    val view = page.view
    val contentHeight = (view.contentHeight * view.resources.displayMetrics.density).toInt().coerceIn(1, MAX_CAPTURE_HEIGHT)
    val width = view.width.coerceAtLeast(1)
    view.measure(View.MeasureSpec.makeMeasureSpec(width, View.MeasureSpec.EXACTLY), View.MeasureSpec.makeMeasureSpec(contentHeight, View.MeasureSpec.EXACTLY))
    view.layout(0, 0, width, contentHeight)
    val bitmap = androidx.core.graphics.createBitmap(width, contentHeight)
    view.draw(android.graphics.Canvas(bitmap))
    view.layout(0, 0, VIEW_WIDTH, VIEW_HEIGHT)
    bitmap
}

suspend fun BrowserPages.pdf(owner: Int, pageId: String, target: File, approval: BrowserApproval): Pair<String?, Int> = export(owner, pageId, "pdf", approval) { page ->
    android.print.PdfPrinter.print(page.view.createPrintDocumentAdapter("Browser Page"), target)
}

private suspend fun <T> BrowserPages.export(owner: Int, pageId: String, actionID: String, approval: BrowserApproval, render: suspend (BrowserSession) -> T): Pair<String?, T> =
    withContext(Dispatchers.Main.immediate) {
        val page = inspectionPage(owner, pageId)
        actionScheduler.schedule(page, "ox.web.browser.$actionID") { current ->
            requireUnchanged(current, approval)
            val rendered = render(current)
            requireUnchanged(current, approval)
            OxLog.info("Browser.$actionID", "host" to (current.url?.toHostOrPlaceholder() ?: "?"))
            current.url to rendered
        }
    }

suspend fun BrowserPages.addInitScript(owner: Int, pageId: String, source: String, domains: List<String>): JsonObject = withContext(Dispatchers.Main.immediate) {
    val page = inspectionPage(owner, pageId)
    val previous = page.initScript
    val normalized = domains.toSortedSet().toList()
    val wrapped = """
        (() => {
          const domains = ${JsonArray(normalized.map(::JsonPrimitive))};
          const host = location.hostname.toLowerCase();
          if (!domains.some(domain => host === domain || host.endsWith('.' + domain))) return;
          $source
        })();
    """.trimIndent()
    if (WebViewFeature.isFeatureSupported(WebViewFeature.DOCUMENT_START_SCRIPT)) {
        previous?.handle?.remove()
        page.initScript = BrowserSession.InitScript(normalized, source, WebViewCompat.addDocumentStartJavaScript(page.view, wrapped, setOf("*")))
    } else {
        throw OxFunctionError("unavailable", "This device's WebView cannot run document-start scripts; update Android System WebView")
    }
    OxLog.info("Browser.addInitScript", "owner" to owner, "domains" to normalized.size, "bytes" to source.length, "replaced" to (previous != null))
    val landed = reload(page)
    if (landed == null) {
        val failure = page.navigationFailure ?: "Browser did not reload after adding an init script"
        close(page, EvalError.navigationFailed(failure))
        throw EvalError.navigationFailed(failure)
    }
    buildJsonObject { put("url", landed) }
}

suspend fun BrowserPages.events(owner: Int, pageId: String, after: String?, names: Set<String>?, limit: Int): JsonObject =
    withContext(Dispatchers.Main.immediate) { inspectionPage(owner, pageId).events.read(after, names, limit) }

suspend fun BrowserPages.waitForEvent(owner: Int, pageId: String, names: Set<String>, timeoutMs: Long): JsonElement =
    withContext(Dispatchers.Main.immediate) { inspectionPage(owner, pageId).events.next(names, timeoutMs) }

suspend fun BrowserPages.eventRecord(owner: Int, pageId: String, id: String): JsonObject? =
    withContext(Dispatchers.Main.immediate) { inspectionPage(owner, pageId).events.record(id) }

fun readEventBody(record: JsonObject, id: String, mode: String?): JsonObject {
    val bodies = listOf("requestBody", "responseBody").count { record[it] != null && record[it] != JsonNull }
    OxLog.info("Browser.readEventBody", "event" to id, "mode" to (mode ?: "raw"), "bodies" to bodies)
    if (mode != "shape") return buildJsonObject {
        put("id", id)
        put("requestBody", record["requestBody"] ?: JsonNull)
        put("responseBody", record["responseBody"] ?: JsonNull)
    }
    return buildJsonObject {
        put("id", id)
        putJsonObject("bodyCoverage") {
            listOf("request", "response").forEach { side ->
                val text = (record["${side}Body"] as? JsonPrimitive)?.contentOrNull
                val parsed = text?.let { runCatching { Json.parseToJsonElement(it) }.getOrNull() }
                val shape = BodyShape()
                this@buildJsonObject.put("${side}Shape", parsed?.let { shape.of(it, 0) } ?: JsonNull)
                putJsonObject(side) {
                    put("status", if (text == null) "unavailable" else if (parsed == null) "invalid_json" else "json")
                    put("shapeTruncated", shape.truncated)
                    put("bodyCompleteness", "unknown")
                }
            }
        }
    }
}

private class BodyShape {
    var budget = 128
    var truncated = false

    fun of(value: JsonElement, depth: Int): JsonObject {
        if (budget <= 0 || depth >= 5) {
            truncated = true
            return buildJsonObject { put("type", "uninspected") }
        }
        budget -= 1
        return when {
            value is JsonObject -> buildJsonObject {
                put("type", "object")
                putJsonObject("properties") {
                    for (key in value.keys.sorted()) {
                        if (budget <= 0) {
                            truncated = true
                            break
                        }
                        if (key.length > 256) {
                            truncated = true
                            continue
                        }
                        put(key, of(value.getValue(key), depth + 1))
                    }
                }
            }
            value is JsonArray -> buildJsonObject {
                put("type", "array")
                if (value.size > 5) truncated = true
                val items = mutableListOf<JsonObject>()
                for (item in value.take(5)) {
                    if (budget <= 0) {
                        truncated = true
                        break
                    }
                    of(item, depth + 1).let { if (it !in items) items += it }
                }
                put("items", JsonArray(items))
            }
            value is JsonNull -> buildJsonObject { put("type", "null") }
            value is JsonPrimitive && value.isString -> buildJsonObject { put("type", "string") }
            value is JsonPrimitive && value.booleanOrNull != null -> buildJsonObject { put("type", "boolean") }
            else -> buildJsonObject { put("type", "number") }
        }
    }
}

private suspend fun BrowserPages.prepareForUserInteraction(page: BrowserSession) {
    page.setEventRecording(paused = true)
    val script = page.initScript ?: return
    if (WebViewFeature.isFeatureSupported(WebViewFeature.DOCUMENT_START_SCRIPT)) script.handle.remove()
    page.initScript = null
    OxLog.info("Service.browserSession", "event" to "scripts", "session" to page.logLabel, "init" to false)
    if (performNavigation(page, NavigationCommand.Reload(fromOrigin = false), "reload", BrowserPages.NAVIGATION_MS) == null) {
        val failure = page.navigationFailure ?: "Browser did not reload before user interaction"
        close(page, EvalError.navigationFailed(failure))
        throw EvalError.navigationFailed(failure)
    }
}

private fun finishUserInteraction(page: BrowserSession) {
    if (page.isOpen) page.setEventRecording(paused = false)
}

private suspend fun BrowserPages.requirePresentablePage(page: BrowserSession) {
    val deadline = System.currentTimeMillis() + PRESENTATION_READY_MS
    while (true) {
        if (!store.contains(page)) {
            throw OxFunctionError("page_unavailable", "The live page is unavailable or blocked. Inspect the preserved page and verify the intended user step before requesting interaction. Do not repeat a mutation to prepare another page.")
        }
        val remaining = deadline - System.currentTimeMillis()
        if (remaining <= 0) throw EvalError.navigationTimeout(PRESENTATION_READY_MS / 1_000)
        if (!page.isReady) OxLog.info("Service.handoff", "outcome" to "waiting", "page" to page.logLabel, "phase" to page.navigationPhase.logLabel)
        waitForNavigationReady(page, remaining)
        val scheme = page.url?.substringBefore(':')?.lowercase()
        if (!store.contains(page) || scheme !in setOf("http", "https")) throw EvalError.notActive()
        if (!page.isReady) continue
        OxLog.info("Service.handoff", "outcome" to "preflight", "page" to page.logLabel, "nav" to page.navigationGeneration, "ready" to true)
        return
    }
}

suspend fun BrowserPages.present(owner: Int, pageId: String): String = withContext(Dispatchers.Main.immediate) {
    val page = inspectionPage(owner, pageId)
    if (handoff.value != null) throw OxFunctionError("busy", "Another page is already being shown to the user")
    val invocation = page.lastInvocation
    val lease = actionScheduler.reserveForPresentation(page, allowUnready = true) ?: throw EvalError.notReady()
    try {
        prepareForUserInteraction(page)
        requirePresentablePage(page)
        if (!lease.isActive || page.lastInvocation !== invocation) throw EvalError.contextInvalidated()
    } catch (error: Throwable) {
        lease.release()
        throw error
    }
    val host = page.url?.toHostOrPlaceholder().orEmpty()
    val domain = invocation?.domain ?: host
    val isLogin = invocation?.actionID == WebSessionContract.LOGIN_ACTION
    val session = ServiceHandoffSession(domain, host, host, page, this@present)
    val capture = if (isLogin) LoginCapture() else null
    val outcome = try {
        capture?.install(page, credentials = false)
        if (!lease.isActive || !page.isOpen) ServiceHandoffSession.Outcome.Failed else {
            handoff.value = session
            OxLog.info("browser.page.presented", "page" to page.logLabel)
            session.run()
        }
    } finally {
        if (handoff.value === session) handoff.value = null
        (page.view.parent as? ViewGroup)?.removeView(page.view)
        page.context.baseContext = application
        popups.closeAll(page)
        capture?.remove()
        finishUserInteraction(page)
        page.lastActiveAt = System.currentTimeMillis()
        OxLog.info("browser.page.returned", "page" to page.logLabel)
    }
    try {
        capture?.let {
            OxLog.info("Service.login.trace", "domain" to domain, "page" to page.logLabel, "steps" to it.steps.size, "truncated" to it.truncated, "outcome" to outcome.rawValue)
            if (outcome == ServiceHandoffSession.Outcome.Completed && lease.isActive) {
                it.steps.forEachIndexed { index, step -> OxLog.info("Service.login.traceStep", "domain" to domain, "page" to page.logLabel, "index" to index, "step" to step.toString()) }
            }
            it.discard()
        }
        if (outcome == ServiceHandoffSession.Outcome.Failed || !lease.isActive) {
            throw OxFunctionError("page_unavailable", "The live page interaction could not be completed. Inspect the preserved page. Do not reopen automatically or repeat a mutation.")
        }
        OxLog.info("Browser.showPage", "outcome" to outcome.rawValue, "domain" to domain, "session" to page.logLabel)
        outcome.rawValue
    } finally {
        lease.release()
    }
}

private const val SNAPSHOT_MS = 3_000L
private const val PRESENTATION_READY_MS = 15_000L
private const val MAX_CAPTURE_HEIGHT = 16_384
internal const val VIEW_WIDTH = 1080
internal const val VIEW_HEIGHT = 2160

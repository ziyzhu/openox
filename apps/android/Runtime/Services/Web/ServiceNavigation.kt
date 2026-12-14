package ai.openox.ox.runtime.services.web

import ai.openox.ox.diagnostics.LogPrivacy
import ai.openox.ox.diagnostics.OxLog
import kotlin.coroutines.cancellation.CancellationException
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull

sealed interface NavigationCommand {
    class Load(val url: String) : NavigationCommand
    class Reload(val fromOrigin: Boolean) : NavigationCommand
    data object Back : NavigationCommand
    data object Forward : NavigationCommand
}

internal suspend fun BrowserPages.performNavigation(page: BrowserSession, command: NavigationCommand, label: String, timeoutMs: Long): String? {
    if (!store.contains(page)) return null
    val lease = NavigationLease(label, timeoutMs)
    page.navigationFailure = null
    val load = NavigationLoad(lease, page.navigationGeneration)
    if (!transitionNavigation(NavigationEvent.LoadStarted(load), page)) {
        page.navigationFailure = "Browser was busy with another navigation"
        OxLog.info("Service.navigation", "outcome" to "rejected-busy", "session" to page.logLabel, "label" to label, "phase" to page.navigationPhase.logLabel)
        return null
    }
    when (command) {
        is NavigationCommand.Load -> page.view.loadUrl(command.url)
        is NavigationCommand.Reload -> page.url?.takeIf { command.fromOrigin }?.let { page.view.loadUrl(it, mapOf("Cache-Control" to "no-cache")) } ?: page.view.reload()
        NavigationCommand.Back -> if (page.view.canGoBack()) page.view.goBack() else transitionNavigation(NavigationEvent.StartFailed(lease), page)
        NavigationCommand.Forward -> if (page.view.canGoForward()) page.view.goForward() else transitionNavigation(NavigationEvent.StartFailed(lease), page)
    }
    OxLog.info("Service.navigation", "outcome" to "start", "session" to page.logLabel, "id" to lease.id, "label" to label, "nav" to "${page.navigationGeneration}/${page.finishedNavigationGeneration}")
    lease.timeoutJob = scope.launch {
        delay(timeoutMs)
        navigationTimedOut(lease, page)
    }
    return try {
        lease.completion.await()
    } catch (error: CancellationException) {
        abandonNavigation(lease, page, "cancelled")
        throw error
    }
}

internal fun BrowserPages.abandonNavigation(lease: NavigationLease, page: BrowserSession, reason: String) {
    if (!store.contains(page) || page.navigationPhase.load?.lease !== lease) return
    if (!transitionNavigation(NavigationEvent.Abandoned(lease, reason), page)) return
    OxLog.info("Service.navigation", "outcome" to "abandoned", "session" to page.logLabel, "id" to lease.id, "label" to lease.label, "reason" to reason)
}

private suspend fun BrowserPages.navigationTimedOut(lease: NavigationLease, page: BrowserSession) {
    if (!store.contains(page) || page.navigationPhase.load?.lease !== lease) return
    val phase = page.navigationPhase
    val url = page.url
    if (phase is NavigationPhase.Navigating && phase.navigation.committed && url != null) {
        val document = (runCatching { evalOnce(page, "return document.readyState;", 1_000) }.getOrNull() as? JsonPrimitive)?.contentOrNull
        if (!store.contains(page) || page.navigationPhase.load?.lease !== lease) return
        val current = page.navigationPhase as? NavigationPhase.Navigating
        if (current?.navigation === phase.navigation && page.url == url && (document == "interactive" || document == "complete")) {
            if (!transitionNavigation(NavigationEvent.DocumentReady(phase.navigation, url), page)) return
            OxLog.info("Service.navigation", "outcome" to "document-ready", "session" to page.logLabel, "nav" to phase.navigation.generation, "document" to document, "seconds" to lease.timeoutMs / 1_000)
            verifyNavigation(page, phase.navigation, url)
            return
        }
    }
    val label = page.navigationPhase.logLabel
    val committed = page.navigationPhase.load?.committed ?: false
    page.navigationFailure = page.navigationFailure ?: "navigation timed out after ${lease.timeoutMs / 1_000} seconds"
    transitionNavigation(NavigationEvent.TimedOut(lease), page)
    OxLog.error("Service.navigation", "outcome" to "timeout", "session" to page.logLabel, "id" to lease.id, "label" to lease.label, "seconds" to lease.timeoutMs / 1_000, "phase" to label, "committed" to committed)
}

private fun BrowserPages.verifyNavigation(page: BrowserSession, load: NavigationLoad, url: String) {
    if (!BrowserNavigation.allowsServiceNavigation(url, page.userHost)) {
        transitionNavigation(NavigationEvent.Verified(load, url, NavigationVerification.DispatcherMissing), page)
        return
    }
    if (!transitionNavigation(NavigationEvent.Verified(load, url, NavigationVerification.Ready), page)) return
    OxLog.info("BrowserSession.navigation", "outcome" to "ready", "session" to page.logLabel, "nav" to load.generation, "host" to url.toHostOrPlaceholder())
}

private fun BrowserPages.scheduleNavigationSettlement(page: BrowserSession, settlement: NavigationSettlement) {
    settlement.job = scope.launch {
        delay(SETTLEMENT_MS)
        receive(NavigationEvent.Settled(settlement), page)
    }
}

internal fun BrowserPages.receive(event: NavigationEvent, page: BrowserSession) {
    if (!store.contains(page)) return
    when (event) {
        NavigationEvent.Started -> {
            if (!transitionNavigation(event, page)) return
            OxLog.info("Service.navigation", "outcome" to "start-event", "session" to page.logLabel, "phase" to page.navigationPhase.logLabel, "active" to actionScheduler.activeInvocationCount(page), "queued" to actionScheduler.queuedInvocationCount(page))
        }
        NavigationEvent.Redirected -> {
            val load = page.navigationPhase.load ?: return OxLog.info("Service.navigation", "outcome" to "ignored-stale-redirect", "session" to page.logLabel)
            if (!transitionNavigation(event, page)) return
            OxLog.info("Service.navigation", "outcome" to "redirect", "session" to page.logLabel, "nav" to load.generation, "url" to LogPrivacy.url(page.url ?: "?"))
        }
        NavigationEvent.Committed -> {
            val phase = page.navigationPhase as? NavigationPhase.Navigating ?: return OxLog.info("Service.navigation", "outcome" to "ignored-stale-commit", "session" to page.logLabel)
            if (!transitionNavigation(event, page)) return
            OxLog.info("Service.navigation", "outcome" to "commit", "session" to page.logLabel, "nav" to phase.navigation.generation)
        }
        is NavigationEvent.Finished -> {
            val phase = page.navigationPhase as? NavigationPhase.Navigating
                ?: return OxLog.info("Service.navigation", "outcome" to "ignored-stale-finish", "session" to page.logLabel, "url" to LogPrivacy.url(event.url))
            if (!transitionNavigation(event, page)) return
            val ms = page.navigationStartedAt?.let { System.currentTimeMillis() - it } ?: -1
            OxLog.info("Service.navigation", "outcome" to "finish", "session" to page.logLabel, "nav" to phase.navigation.generation, "committed" to phase.navigation.committed, "ms" to ms, "url" to LogPrivacy.url(event.url))
            page.navigationPhase.settlement?.let { scheduleNavigationSettlement(page, it) }
        }
        is NavigationEvent.Settled -> {
            if (!transitionNavigation(event, page)) return
            OxLog.info("Service.navigation", "outcome" to "settled", "session" to page.logLabel, "nav" to event.settlement.load.generation, "delayMs" to SETTLEMENT_MS, "url" to LogPrivacy.url(event.settlement.url))
            verifyNavigation(page, event.settlement.load, event.settlement.url)
        }
        is NavigationEvent.Failed -> {
            val load = page.navigationPhase.load
            if (load == null || !transitionNavigation(event, page)) return OxLog.info("Service.navigation", "outcome" to "ignored-stale-failure", "session" to page.logLabel)
            OxLog.error("Service.navigation", "outcome" to "failed", "session" to page.logLabel, "nav" to load.generation, "failure" to LogPrivacy.text(event.message))
        }
        NavigationEvent.BecameDownload -> {
            val load = page.navigationPhase.load ?: return
            if (!transitionNavigation(event, page)) return
            OxLog.info("Service.navigation", "outcome" to "download", "session" to page.logLabel, "nav" to load.generation)
        }
        NavigationEvent.WebContentProcessTerminated -> {
            val active = actionScheduler.activeInvocationCount(page)
            val queued = actionScheduler.queuedInvocationCount(page)
            val phase = page.navigationPhase.logLabel
            if (!transitionNavigation(event, page)) return
            page.events.append("crash")
            val fields = arrayOf("outcome" to "process-terminated", "session" to page.logLabel, "phase" to phase, "active" to active, "queued" to queued)
            if (active == 0 && queued == 0) OxLog.info("Service.navigation", *fields) else OxLog.error("Service.navigation", *fields)
        }
        else -> transitionNavigation(event, page)
    }
}

internal fun String.toHostOrPlaceholder(): String = toHttpUrlOrNull()?.host ?: "?"

private const val SETTLEMENT_MS = 400L

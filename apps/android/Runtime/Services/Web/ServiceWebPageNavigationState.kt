package ai.openox.ox.runtime.services.web

import ai.openox.ox.diagnostics.OxLog
import java.util.UUID
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Job

class NavigationLease(val label: String, val timeoutMs: Long) {
    val id: String = UUID.randomUUID().toString().take(8)
    internal val completion = CompletableDeferred<String?>()
    internal var timeoutJob: Job? = null

    fun settleCompletion(url: String?) {
        timeoutJob?.cancel()
        completion.complete(url)
    }
}

class NavigationLoad(val lease: NavigationLease?, val generation: Int) {
    var committed = false
}

class NavigationSettlement(val load: NavigationLoad, val url: String) {
    internal var job: Job? = null

    fun cancel() {
        job?.cancel()
        job = null
    }
}

sealed interface NavigationPhase {
    data class Unavailable(val reason: String) : NavigationPhase
    data object Ready : NavigationPhase
    class Navigating(val navigation: NavigationLoad) : NavigationPhase
    class Settling(val pending: NavigationSettlement) : NavigationPhase
    class Verifying(val navigation: NavigationLoad, val url: String) : NavigationPhase

    val logLabel: String
        get() = when (this) {
            is Unavailable -> "unavailable:$reason"
            Ready -> "ready"
            is Navigating -> "navigating:${navigation.lease?.label ?: "external"}:${navigation.generation}"
            is Settling -> "settling:${pending.load.lease?.label ?: "external"}:${pending.load.generation}"
            is Verifying -> "verifying:${navigation.lease?.label ?: "external"}:${navigation.generation}"
        }

    val load: NavigationLoad?
        get() = when (this) {
            is Navigating -> navigation
            is Verifying -> navigation
            is Settling -> pending.load
            is Unavailable, Ready -> null
        }

    val settlement: NavigationSettlement? get() = (this as? Settling)?.pending
}

enum class NavigationVerification { Ready, DispatcherMissing }

sealed interface NavigationEvent {
    class LoadStarted(val load: NavigationLoad) : NavigationEvent
    data object Started : NavigationEvent
    data object Redirected : NavigationEvent
    data object Committed : NavigationEvent
    class Finished(val url: String) : NavigationEvent
    class DocumentReady(val load: NavigationLoad, val url: String) : NavigationEvent
    class Settled(val settlement: NavigationSettlement) : NavigationEvent
    class Verified(val load: NavigationLoad, val url: String, val verification: NavigationVerification) : NavigationEvent
    class StartFailed(val lease: NavigationLease) : NavigationEvent
    class Abandoned(val lease: NavigationLease, val reason: String) : NavigationEvent
    class TimedOut(val lease: NavigationLease) : NavigationEvent
    class Failed(val message: String) : NavigationEvent
    data object BecameDownload : NavigationEvent
    data object WebContentProcessTerminated : NavigationEvent
    class Terminated(val error: Throwable) : NavigationEvent

    val logLabel: String get() = javaClass.simpleName.replaceFirstChar(Char::lowercase)
}

internal fun BrowserSession.transition(event: NavigationEvent, failPending: (Throwable) -> Unit, advance: () -> Unit): Boolean {
    try {
        return when (event) {
            is NavigationEvent.LoadStarted -> when (navigationPhase) {
                NavigationPhase.Ready, is NavigationPhase.Unavailable -> {
                    navigationPhase = NavigationPhase.Navigating(event.load)
                    navigationStartedAt = System.currentTimeMillis()
                    true
                }
                else -> false
            }
            NavigationEvent.Started -> {
                interruptEvaluations(EvalError.contextInvalidated())
                navigationGeneration += 1
                navigationStartedAt = System.currentTimeMillis()
                navigationPhase.settlement?.cancel()
                navigationPhase = NavigationPhase.Navigating(NavigationLoad(navigationPhase.load?.lease, navigationGeneration))
                true
            }
            NavigationEvent.Redirected -> navigationPhase.load != null
            NavigationEvent.Committed -> {
                val phase = navigationPhase as? NavigationPhase.Navigating ?: return false
                phase.navigation.committed = true
                true
            }
            is NavigationEvent.Finished -> {
                val phase = navigationPhase as? NavigationPhase.Navigating ?: return false
                finishedNavigationGeneration = phase.navigation.generation
                navigationPhase = NavigationPhase.Settling(NavigationSettlement(phase.navigation, event.url))
                true
            }
            is NavigationEvent.DocumentReady -> {
                val phase = navigationPhase as? NavigationPhase.Navigating ?: return false
                if (phase.navigation !== event.load || !event.load.committed || navigationGeneration != event.load.generation) return false
                finishedNavigationGeneration = event.load.generation
                navigationPhase = NavigationPhase.Verifying(event.load, event.url)
                true
            }
            is NavigationEvent.Settled -> {
                val phase = navigationPhase as? NavigationPhase.Settling ?: return false
                if (navigationGeneration != event.settlement.load.generation || phase.pending !== event.settlement) return false
                event.settlement.job = null
                navigationPhase = NavigationPhase.Verifying(event.settlement.load, event.settlement.url)
                true
            }
            is NavigationEvent.Verified -> {
                val phase = navigationPhase as? NavigationPhase.Verifying ?: return false
                if (navigationGeneration != event.load.generation || phase.navigation !== event.load || phase.url != event.url) return false
                when (event.verification) {
                    NavigationVerification.Ready -> {
                        navigationPhase = NavigationPhase.Ready
                        event.load.lease?.settleCompletion(event.url)
                        finishedNavigations.tryEmit(event.url)
                    }
                    NavigationVerification.DispatcherMissing -> {
                        navigationPhase = NavigationPhase.Unavailable("dispatcher")
                        event.load.lease?.settleCompletion(null)
                        failPending(EvalError.notReady())
                    }
                }
                advance()
                true
            }
            is NavigationEvent.StartFailed -> {
                val phase = navigationPhase as? NavigationPhase.Navigating ?: return false
                if (phase.navigation.lease !== event.lease) return false
                navigationPhase = NavigationPhase.Unavailable("start-failed")
                event.lease.settleCompletion(null)
                failPending(EvalError.notActive())
                true
            }
            is NavigationEvent.Abandoned -> {
                if (navigationPhase.load?.lease !== event.lease) return false
                navigationPhase.settlement?.cancel()
                view.stopLoading()
                navigationPhase = NavigationPhase.Unavailable(event.reason)
                event.lease.settleCompletion(null)
                failPending(EvalError.contextInvalidated())
                true
            }
            is NavigationEvent.TimedOut -> {
                if (navigationPhase.load?.lease !== event.lease) return false
                navigationPhase.settlement?.cancel()
                view.stopLoading()
                navigationPhase = NavigationPhase.Unavailable("timeout")
                event.lease.settleCompletion(null)
                failPending(EvalError.navigationTimeout(event.lease.timeoutMs / 1_000))
                true
            }
            is NavigationEvent.Failed -> {
                val load = navigationPhase.load ?: return false
                navigationPhase.settlement?.cancel()
                navigationFailure = navigationFailure ?: event.message
                navigationPhase = NavigationPhase.Unavailable("failed")
                load.lease?.settleCompletion(null)
                failPending(EvalError.navigationFailed(event.message))
                advance()
                true
            }
            NavigationEvent.BecameDownload -> {
                val load = navigationPhase.load ?: return false
                navigationPhase.settlement?.cancel()
                val failure = "navigation became a download; read the page's download events for the file saved to this conversation"
                navigationFailure = navigationFailure ?: failure
                load.lease?.settleCompletion(null)
                navigationPhase = NavigationPhase.Unavailable("download")
                failPending(EvalError.navigationFailed(failure))
                true
            }
            NavigationEvent.WebContentProcessTerminated -> {
                settleActiveNavigation()
                navigationPhase = NavigationPhase.Unavailable("process-terminated")
                interruptEvaluations(EvalError.contextInvalidated())
                failPending(EvalError.navigationFailed("web content process terminated"))
                true
            }
            is NavigationEvent.Terminated -> {
                settleActiveNavigation()
                navigationPhase = NavigationPhase.Unavailable("terminated")
                failPending(event.error)
                interruptEvaluations(event.error)
                true
            }
        }
    } finally {
        resolveNavigationWaiters()
    }
}

private fun BrowserSession.settleActiveNavigation() {
    navigationPhase.settlement?.cancel()
    navigationPhase.load?.lease?.settleCompletion(null)
}

internal fun BrowserPages.transitionNavigation(event: NavigationEvent, page: BrowserSession): Boolean {
    val owned = store.contains(page)
    if (!owned && event is NavigationEvent.Terminated) return page.transition(event, {}, {})
    if (!owned) {
        OxLog.error("Service.navigation", "outcome" to "transition-rejected", "session" to page.logLabel, "event" to event.logLabel, "ownership" to "lost")
        return false
    }
    val accepted = page.transition(
        event,
        failPending = { error -> if (store.contains(page)) actionScheduler.failPending(page, error) },
        advance = { if (store.contains(page)) actionScheduler.advance(page) },
    )
    if (!accepted) OxLog.error("Service.navigation", "outcome" to "transition-rejected", "session" to page.logLabel, "event" to event.logLabel, "phase" to page.navigationPhase.logLabel)
    return accepted
}

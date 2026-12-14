package ai.openox.ox.runtime.services.web

import ai.openox.ox.diagnostics.LogPrivacy
import ai.openox.ox.diagnostics.OxLog
import android.content.MutableContextWrapper
import android.os.SystemClock
import android.webkit.WebView
import java.util.UUID
import kotlin.coroutines.cancellation.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.launch

class ServiceHandoffSession internal constructor(
    val serviceDomain: String,
    val title: String,
    val navigationTitle: String,
    internal val servicePage: BrowserSession,
    private val pages: BrowserPages,
) {
    enum class Outcome(val rawValue: String) { Completed("completed"), Cancelled("cancelled"), Failed("failed") }

    enum class Phase(val rawValue: String) { Ready("ready"), Running("running"), Completed("completed"), Cancelled("cancelled"), Failed("failed") }

    val id: String = UUID.randomUUID().toString()
    val servicePageID: String get() = servicePage.id
    val view: WebView get() = servicePage.view
    val context: MutableContextWrapper get() = servicePage.context
    private val currentPhase = MutableStateFlow(Phase.Ready)
    val phase: StateFlow<Phase> = currentPhase
    private var startedAt = SystemClock.uptimeMillis()
    private val completion = CompletableDeferred<Outcome>()

    suspend fun run(): Outcome {
        terminalOutcome?.let { return it }
        currentPhase.value = Phase.Running
        startedAt = SystemClock.uptimeMillis()
        OxLog.info("ServiceHandoffSession.state", "domain" to serviceDomain, "attempt" to id.take(8), "phase" to "running", *diagnosticContext())
        return try {
            completion.await()
        } catch (error: CancellationException) {
            cancel()
            throw error
        }
    }

    fun dismissPresentation() = finish(Outcome.Completed)

    fun cancel() = finish(Outcome.Cancelled)

    fun presentationFailed() = finish(Outcome.Failed)

    fun goBack() = perform(NavigationCommand.Back, "back")

    fun goForward() = perform(NavigationCommand.Forward, "forward")

    fun reload() = perform(NavigationCommand.Reload(fromOrigin = false), "reload")

    fun navigate(url: String): Boolean {
        if (currentPhase.value != Phase.Running || !BrowserNavigation.allowsServiceNavigation(url)) {
            OxLog.warning("ServiceHandoffSession.address", "outcome" to "rejected", "domain" to serviceDomain, "attempt" to id.take(8), "host" to url.toHostOrPlaceholder(), "phase" to currentPhase.value.rawValue)
            return false
        }
        perform(NavigationCommand.Load(url), "load")
        return true
    }

    private fun perform(command: NavigationCommand, label: String) {
        pages.scope.launch { pages.performNavigation(servicePage, command, label, BrowserPages.NAVIGATION_MS) }
    }

    private fun diagnosticContext(): Array<Pair<String, Any?>> = arrayOf(
        "elapsedMs" to SystemClock.uptimeMillis() - startedAt,
        "session" to servicePage.logLabel,
        "nav" to "${servicePage.navigationGeneration}/${servicePage.finishedNavigationGeneration}",
        "loading" to servicePage.isLoading,
        "progress" to view.progress / 100.0,
        "current" to LogPrivacy.url(servicePage.url ?: "?"),
    )

    private fun finish(outcome: Outcome) {
        if (terminalOutcome != null) return
        currentPhase.value = when (outcome) {
            Outcome.Completed -> Phase.Completed
            Outcome.Cancelled -> Phase.Cancelled
            Outcome.Failed -> Phase.Failed
        }
        OxLog.info("ServiceHandoffSession.state", "domain" to serviceDomain, "attempt" to id.take(8), "phase" to outcome.rawValue, *diagnosticContext())
        completion.complete(outcome)
    }

    private val terminalOutcome: Outcome?
        get() = when (currentPhase.value) {
            Phase.Completed -> Outcome.Completed
            Phase.Cancelled -> Outcome.Cancelled
            Phase.Failed -> Outcome.Failed
            Phase.Ready, Phase.Running -> null
        }
}

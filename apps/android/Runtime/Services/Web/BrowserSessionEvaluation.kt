package ai.openox.ox.runtime.services.web

import ai.openox.ox.diagnostics.OxLog
import ai.openox.ox.runtime.vm.OxFunctionError
import java.util.UUID
import kotlin.coroutines.cancellation.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull

object EvalError {
    fun timeout(seconds: Long) = OxFunctionError("timeout", "JS eval timed out after ${seconds}s")
    fun js(message: String) = OxFunctionError("script_failed", message)
    fun contextInvalidated() = OxFunctionError(CONTEXT_INVALIDATED, "service page navigated while the action was running")
    fun navigationTimeout(seconds: Long) = OxFunctionError("timeout", "service navigation timed out after ${seconds}s")
    fun navigationFailed(message: String) = OxFunctionError("navigation_failed", "service navigation failed: $message")
    fun notActive() = OxFunctionError("page_unavailable", "service page failed to load")
    fun notReady() = OxFunctionError("not_ready", "service action dispatcher is unavailable")
    fun offDomain() = OxFunctionError("off_domain", "service page is off-domain; refusing to invoke")

    const val CONTEXT_INVALIDATED = "context_invalidated"
}

internal suspend fun BrowserPages.waitForNavigationReady(page: BrowserSession, timeoutMs: Long) {
    if (!page.isOpen) throw EvalError.notActive()
    when (val phase = page.navigationPhase) {
        NavigationPhase.Ready -> return
        is NavigationPhase.Unavailable -> throw EvalError.navigationFailed(phase.reason)
        else -> Unit
    }
    val id = UUID.randomUUID().toString()
    val waiter = CompletableDeferred<Unit>()
    page.navigationWaiters[id] = waiter
    try {
        withTimeoutOrNull(timeoutMs) { waiter.await() } ?: throw EvalError.navigationTimeout(timeoutMs / 1_000)
    } finally {
        page.navigationWaiters.remove(id)
    }
}

internal fun BrowserSession.resolveNavigationWaiters() {
    val failure = when (val phase = navigationPhase) {
        NavigationPhase.Ready -> null
        is NavigationPhase.Unavailable -> EvalError.navigationFailed(phase.reason)
        else -> return
    }
    val waiters = navigationWaiters.values.toList()
    navigationWaiters.clear()
    waiters.forEach { if (failure == null) it.complete(Unit) else it.completeExceptionally(failure) }
}

internal suspend fun BrowserPages.evalAsync(page: BrowserSession, js: String, context: String, timeoutMs: Long = BrowserPages.EVALUATE_MS): JsonElement {
    val generation = page.navigationGeneration
    try {
        return evalOnce(page, js, timeoutMs)
    } catch (error: OxFunctionError) {
        if (error.code == EvalError.CONTEXT_INVALIDATED) {
            OxLog.warning("Service.eval", "outcome" to "context-invalidated", "context" to context, "session" to page.logLabel, "nav" to "$generation->${page.navigationGeneration}/${page.finishedNavigationGeneration}")
        }
        throw error
    }
}

internal suspend fun evalOnce(page: BrowserSession, js: String, timeoutMs: Long): JsonElement {
    if (!page.isOpen) throw EvalError.notActive()
    val id = UUID.randomUUID().toString()
    val reply = CompletableDeferred<JsonElement>()
    page.pendingEvaluations[id] = reply
    try {
        page.view.evaluateJavascript(EVALUATION_WRAPPER.replace(REPLY_ID_MARKER, id).replace(BODY_MARKER, js), null)
        return withTimeoutOrNull(timeoutMs) { reply.await() } ?: throw EvalError.timeout(timeoutMs / 1_000)
    } catch (error: CancellationException) {
        page.finishEvaluation(id, Result.failure(error))
        throw error
    } finally {
        page.pendingEvaluations.remove(id)
    }
}

internal fun BrowserSession.receiveEvaluationReply(message: String) {
    val answer = runCatching { Json.parseToJsonElement(message) }.getOrNull() as? JsonObject ?: return
    val id = (answer["id"] as? JsonPrimitive)?.contentOrNull ?: return
    val error = (answer["error"] as? JsonPrimitive)?.contentOrNull
    finishEvaluation(id, if (error != null) Result.failure(evalError(error)) else Result.success(answer["value"] ?: JsonNull))
}

private fun evalError(message: String): OxFunctionError =
    if (message.contains("completion handler for function call is no longer reachable", ignoreCase = true)) EvalError.contextInvalidated() else EvalError.js(message)

internal const val EVALUATION_CHANNEL = "__oxHost"
private const val REPLY_ID_MARKER = "__OX_REPLY_ID__"
private const val BODY_MARKER = "__OX_BODY__"

private val EVALUATION_WRAPPER = """
    (() => {
      const id = "$REPLY_ID_MARKER";
      const reply = payload => {
        try {
          $EVALUATION_CHANNEL.postMessage(JSON.stringify(payload));
        } catch (error) {
          $EVALUATION_CHANNEL.postMessage(JSON.stringify({ id, error: 'Result is not JSON-compatible: ' + String(error && error.message || error) }));
        }
      };
      (async () => {
    $BODY_MARKER
      })().then(
        value => reply({ id, value: value === undefined ? null : value }),
        error => reply({ id, error: String(error && error.message || error) })
      );
    })();
""".trimIndent()

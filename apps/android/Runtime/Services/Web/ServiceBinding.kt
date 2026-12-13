package ai.openox.ox.runtime.services.web

import ai.openox.ox.diagnostics.OxLog
import ai.openox.ox.runtime.services.ServiceDefinition
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.JsonElement

class ServiceBinding internal constructor(
    val service: ServiceDefinition,
    val session: BrowserSession,
    val document: FrameTarget,
    val generation: Int,
    private val pages: BrowserPages,
) {
    suspend fun evaluate(source: String, actionID: String, timeoutMs: Long = BrowserPages.EVALUATE_MS): JsonElement = withContext(Dispatchers.Main.immediate) {
        if (!session.isOpen || session.navigationGeneration != generation) throw EvalError.contextInvalidated()
        if (!service.owns(document.host)) throw EvalError.offDomain()
        pages.actionScheduler.schedule(session, "${service.domain}:$actionID") { page ->
            page.lastInvocation = BrowserSession.Invocation(service.domain, actionID)
            evalOnce(page, document.guarded(source), timeoutMs)
        }
    }
}

suspend fun BrowserPages.bind(owner: Int, service: ServiceDefinition, frameId: String): ServiceBinding = withContext(Dispatchers.Main.immediate) {
    val page = store.requireFramePage(frameId, owner)
    if (!page.isOpen || page.secretAttempt != null) throw EvalError.contextInvalidated()
    val expectedGeneration = page.navigationGeneration
    val document = requireFrame(page, frameId)
    if (!page.isOpen || page.navigationGeneration != expectedGeneration) throw EvalError.contextInvalidated()
    page.serviceDomains += service.domain
    OxLog.info("BrowserSession.bound", "session" to page.logLabel, "service" to service.domain, "document" to document.id, "main" to document.isMainFrame)
    ServiceBinding(service, page, document, page.navigationGeneration, this@bind)
}

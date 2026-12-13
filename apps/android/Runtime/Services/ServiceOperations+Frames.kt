package ai.openox.ox.runtime.services

import ai.openox.ox.diagnostics.OxLog
import ai.openox.ox.runtime.services.repository.Repository
import ai.openox.ox.runtime.services.web.BrowserPages
import ai.openox.ox.runtime.services.web.WebConversationContract
import ai.openox.ox.runtime.services.web.WebSessionContract
import ai.openox.ox.runtime.vm.OxFunctionError
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

internal suspend fun ServiceTools.invokeFrameAction(
    conversation: Int,
    service: ServiceDefinition,
    actionID: String,
    frameID: String,
    input: JsonObject,
    session: JsonObject?,
    approve: suspend (label: String, required: Boolean) -> Boolean,
): JsonElement {
    val frame = pages.frame(conversation, frameID)
    val loginPage = if (actionID == WebSessionContract.LOGIN_ACTION && WebSessionContract.isEnabled(service)) pageContaining(conversation, frameID) else null
    val result = invokeFrameAction(conversation, service, actionID, frame, input, session, approve)
    return loginPage?.let { loginResult(conversation, service, it) } ?: result
}

internal suspend fun ServiceTools.invokeFrameAction(
    conversation: Int,
    service: ServiceDefinition,
    actionID: String,
    frame: BrowserPages.Frame,
    input: JsonObject,
    session: JsonObject?,
    approve: suspend (label: String, required: Boolean) -> Boolean,
): JsonElement {
    val name = service.qualified(actionID)
    val action = service.action(actionID)
        ?: throw OxFunctionError("unknown_action", "$name is not defined. Actions: ${service.actions.mapNotNull { it.string("id") }.joinToString(", ")}")
    if (!service.owns(frame.host)) {
        throw OxFunctionError("off_domain", "The frame is on ${frame.host}, outside ${service.domain}. Navigate the page to the action's baseUrl and use its fresh frameId")
    }
    attachServiceIfNeeded(conversation, service.domain)
    if (service.repository == Repository.LOCAL_ID) authorize(conversation, frame.host, null)
    val approvalNeeded = actionID != WebConversationContract.ACTION_ID || WebConversationContract.requiresApproval(input)
    if (approvalNeeded && !approve(action.string("label") ?: actionID, action.flag("requireApproval"))) {
        throw OxFunctionError("permission_denied", "The user did not allow $name, or its Action policy blocks it. No action was executed. Stop and do not retry unless the user asks")
    }
    val standard = actionID == WebSessionContract.LIST_ACTION || actionID == WebSessionContract.LOGIN_ACTION
    session?.let { WebSessionContract.destination(it, service.domain) }
    if (!standard && (action.flag("requireAuth") || session != null)) {
        if (!WebSessionContract.isEnabled(service)) throw OxFunctionError("authentication_required", "$name requires authentication, but the service defines no listSessions and login actions")
        val known = invokeAction(conversation, service, frame, WebSessionContract.LIST_ACTION, JsonObject(emptyMap())).also { WebSessionContract.validateSessions(it, service.domain) } as? JsonArray
        if (known.isNullOrEmpty() || (session != null && session !in known)) {
            throw OxFunctionError(
                "authentication_required",
                "No logged-in session was selected or discovered. No action was executed. Invoke the website's standard login action if needed, show the page with ox.web.browser.showPage, then list sessions again",
            )
        }
    }
    val started = System.nanoTime()
    try {
        return invokeAction(conversation, service, frame, actionID, input).also {
            if (actionID == WebSessionContract.LIST_ACTION) WebSessionContract.validateSessions(it, service.domain)
            OxLog.info("Service.frame.invoked", "service" to service.domain, "action" to actionID, "frame" to frame.id, "origin" to frame.origin, "value" to it.logShape)
        }
    } finally {
        OxLog.info(
            "service.invoke", "service" to service.domain, "action" to actionID, "repository" to service.repository,
            "durationMs" to (System.nanoTime() - started) / 1_000_000,
        )
    }
}

private suspend fun ServiceTools.pageContaining(conversation: Int, frameID: String): String? =
    pages.list(conversation).mapNotNull { (it as? JsonObject)?.takeIf { page -> page.flag("owned") }?.string("pageId") }
        .firstOrNull { pageID -> runCatching { pages.frames(conversation, pageID) }.getOrDefault(emptyList()).any { it.id == frameID } }

internal fun ServiceTools.described(frame: BrowserPages.Frame, known: List<ServiceDefinition>, attached: Set<String>) = buildJsonObject {
    val owner = known.filter { it.owns(frame.host) }.maxByOrNull { it.domain.length }
    put("id", frame.id)
    put("parentId", null as String?)
    put("origin", frame.origin)
    put("isMainFrame", true)
    put("serviceID", owner?.let { "web:${it.domain}" })
    put("attached", owner != null && owner.domain in attached)
}

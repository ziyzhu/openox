package ai.openox.ox.runtime.services

import ai.openox.ox.diagnostics.OxLog
import ai.openox.ox.runtime.services.repository.Repository
import ai.openox.ox.runtime.services.web.BrowserSessionStore
import ai.openox.ox.runtime.services.web.FrameTarget
import ai.openox.ox.runtime.services.web.bind
import ai.openox.ox.runtime.services.web.WebConversation
import ai.openox.ox.runtime.services.web.WebConversationContract
import ai.openox.ox.runtime.vm.Actions
import ai.openox.ox.runtime.vm.ExecutionBudget
import ai.openox.ox.runtime.vm.OxFunctionError
import java.util.concurrent.ConcurrentHashMap
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive

internal suspend fun ServiceTools.invokeAction(conversation: Int, service: ServiceDefinition, frame: FrameTarget, actionID: String, input: JsonObject): JsonElement {
    val key = JsonPrimitive("${service.domain}:${service.revision}")
    val script = """
        if (!Object.hasOwn(window, '__oxServiceRuntimes')) Object.defineProperty(window, '__oxServiceRuntimes', { value: new Map() });
        let __oxService = window.__oxServiceRuntimes.get($key);
        if (!__oxService) {
        ${runtime()}
          __oxService = window.__openOxCreateServiceRuntime(${JsonPrimitive(service.domain)});
          const __oxPrevious = window.ox;
          window.ox = __oxService;
          try {
            {
        ${service.source}
            }
          } finally {
            window.ox = __oxPrevious;
          }
          window.__oxServiceRuntimes.set($key, __oxService);
        }
        return await __oxService.callServiceAction(${JsonPrimitive(actionID)}, $input);
    """.trimIndent()
    return pages.bind(conversation, service, frame.id).evaluate(script, actionID, ServiceTools.ACTION_MS)
}

suspend fun ServiceTools.invokeFromClient(conversation: Int, domain: String, actionID: String, input: JsonObject, session: JsonObject?, approve: Boolean?): JsonElement {
    val service = services.resolve(domain)
    val action = service.action(actionID) ?: throw OxFunctionError("unknown_action", "web:${service.domain}:$actionID is not defined")
    if (actionID == ServiceDefinition.LOGIN) {
        throw OxFunctionError("unavailable", "Login requires a user interaction. Invoke the service login action through a conversation VM so Ox can present and await its live page")
    }
    if (actionID == WebConversationContract.ACTION_ID && service.supportsConversation) {
        if (WebConversationContract.requiresApproval(input) && action.flag("requireApproval") && approve != true) {
            throw OxFunctionError("permission_denied", "Submitting to ${service.name} requires approve=true")
        }
        if (service.repository == Repository.LOCAL_ID) authorizeFromClient(conversation, service.domain, approve)
        return webConversations.invoke(service, input, WebConversation.Owner.Client, conversationPages(conversation), session = session)
    }
    val frame = debugFrame(conversation, service, service.resolvedBaseUrl(action, input))
    if (service.repository == Repository.LOCAL_ID) authorizeFromClient(conversation, frame.host, approve)
    return invokeFrameAction(conversation, service, actionID, frame, input, session) { _, required -> !required || approve == true }
}

private fun ServiceTools.conversationPages(conversation: Int) = object : WebConversation.Pages {
    override val pageOwner = conversation

    override suspend fun open(service: ServiceDefinition, url: String): Pair<String, String> {
        val opened = pages.open(conversation, url, purpose = BrowserSessionStore.Purpose.Conversation)
        return (opened.getValue("pageId") as JsonPrimitive).content to (opened.getValue("mainFrameId") as JsonPrimitive).content
    }

    override suspend fun generation(pageId: String): Int? = pages.generation(conversation, pageId)

    override suspend fun run(service: ServiceDefinition, frameId: String, action: String, input: JsonObject): JsonElement {
        val frame = pages.frame(conversation, frameId)
        if (!service.owns(frame.host)) throw OxFunctionError("off_domain", "The website conversation page left ${service.domain}")
        return invokeAction(conversation, service, frame, action, input)
    }

    override suspend fun evaluate(frameId: String, script: String): JsonElement = pages.evaluate(conversation, frameId, script)

    override suspend fun close(pageId: String) {
        runCatching { pages.close(conversation, pageId) }
    }
}

private fun ServiceTools.authorizeFromClient(conversation: Int, host: String, approve: Boolean?) {
    if (trusted[conversation]?.contains(host) == true) return
    if (approve != true) throw OxFunctionError("permission_denied", "Running scripts on $host requires approve=true")
    trusted.getOrPut(conversation) { ConcurrentHashMap.newKeySet() } += host
}

internal suspend fun ServiceTools.authorize(conversation: Int, host: String, budget: ExecutionBudget?) {
    val sites = trusted.getOrPut(conversation) { ConcurrentHashMap.newKeySet() }
    if (host in sites) return
    val action = Actions.browserSite(host)
    val allowed = if (budget != null) budget.exempt { approver.allows(conversation, action, null, ActionPolicy.Ask, null) }
    else approver.allows(conversation, action, null, ActionPolicy.Ask, null)
    OxLog.info("Service.invoke.approval", "name" to action, "allow" to allowed)
    if (!allowed) throw OxFunctionError("permission_denied", "The user did not allow access to $host. Stop and do not retry unless the user asks")
    sites += host
}

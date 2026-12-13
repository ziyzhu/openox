package ai.openox.ox.runtime.services

import ai.openox.ox.diagnostics.OxLog
import ai.openox.ox.runtime.services.repository.Repository
import ai.openox.ox.runtime.vm.Actions
import ai.openox.ox.runtime.vm.OxFunctionError
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.put

internal fun ServiceTools.attachServiceIfNeeded(conversation: Int, domain: String) {
    val current = attached(conversation)
    if (domain in current) return
    setAttached(conversation, current + domain)
    OxLog.info("bridge.service.attach", "domain" to domain, "implicit" to true)
}

suspend fun ServiceTools.invokeAction(conversation: Int, arguments: JsonObject): JsonElement {
    val name = arguments.required("name")
    val parts = name.split(':')
    val input = arguments["input"] as? JsonObject ?: JsonObject(emptyMap())
    if (parts.size != 3) throw OxFunctionError("unavailable", "Only web service actions named web:<domain>:<action> are available on this device yet")
    val (kind, domain, actionID) = parts
    return when {
        kind == "mcp" -> invokeMCPAction(conversation, domain, actionID, input)
        kind == "api" -> invokeAPIAction(conversation, domain, actionID, input)
        kind == "ios" && natives != null -> invokeNativeAction(conversation, domain, actionID, input)
        kind == "web" -> {
            val service = services.resolve(domain)
            val frameID = arguments.string("frameId")
                ?: throw OxFunctionError("frame_required", "Web service actions require an explicit frameId. Open a page or list its frames and select the matching document")
            invokeFrameAction(conversation, service, actionID, frameID, input, arguments["session"] as? JsonObject) { label, required ->
                approver.allows(conversation, service.qualified(actionID), "${service.name} - $label", if (required) ActionPolicy.Ask else ActionPolicy.Allow, input)
            }
        }
        else -> throw OxFunctionError("unavailable", "Only web service actions named web:<domain>:<action> are available on this device yet")
    }
}

private suspend fun ServiceTools.invokeAPIAction(conversation: Int, domain: String, actionID: String, input: JsonObject): JsonElement {
    val apis = apis ?: throw OxFunctionError("service_not_found", "No API service is defined for $domain")
    val service = apis.find(domain) ?: throw OxFunctionError("service_not_found", "No API service is defined for $domain")
    attachServiceIfNeeded(conversation, service.domain)
    if (actionID == "credentialStatus" || actionID == "configureCredentials") {
        return apis.standard(conversation, service, actionID) {
            if (!approver.allows(conversation, Actions.serviceLogin, null, null, buildJsonObject { put("domain", service.domain) })) {
                throw OxFunctionError("permission_denied", "The user did not allow setting up ${service.domain}. Stop and do not retry unless the user asks")
            }
        }
    }
    return service.invoke(actionID, input) { label, required ->
        approver.allows(conversation, "api:${service.domain}:$actionID", "${apis.name(service)} - $label", if (required) ActionPolicy.Ask else ActionPolicy.Allow, input)
    }
}

private suspend fun ServiceTools.invokeNativeAction(conversation: Int, domain: String, actionID: String, input: JsonObject): JsonElement {
    val natives = natives!!
    val service = natives.find("ios:$domain") ?: throw OxFunctionError("service_not_found", "No native service is defined for ios:$domain")
    attachServiceIfNeeded(conversation, service.domain)
    if (actionID == "permissionStatus" || actionID == "requestPermission") {
        if (actionID == "requestPermission" && !approver.allows(conversation, Actions.serviceLogin, null, null, buildJsonObject { put("domain", service.domain) })) {
            throw OxFunctionError("permission_denied", "The user did not allow requesting ${service.name} access. Stop and do not retry unless the user asks")
        }
        return natives.standard(service, actionID)
    }
    return natives.implementation(service).invoke(
        actionID, input,
        approve = { name, label, required -> approver.allows(conversation, name, "${service.name} - $label", if (required) ActionPolicy.Ask else ActionPolicy.Allow, input) },
        nativeInvocation = { id, args -> natives.invoke(conversation, service, id, args) },
    )
}

private suspend fun ServiceTools.invokeMCPAction(conversation: Int, domain: String, actionID: String, input: JsonObject): JsonElement {
    val definition = mcpDefinition(domain) ?: throw OxFunctionError("service_not_found", "No MCP service is defined for $domain")
    val mcp = mcp!!
    attachServiceIfNeeded(conversation, definition.domain)
    if (actionID == "connectionStatus" || actionID == "authorize") {
        return mcp.standard(definition, actionID) {
            if (!approver.allows(conversation, Actions.serviceLogin, null, null, buildJsonObject { put("domain", definition.domain) })) {
                throw OxFunctionError("permission_denied", "The user did not allow authorizing ${definition.name}. Stop and do not retry unless the user asks")
            }
        }
    }
    return mcp.invoke(
        definition, actionID, input,
        approve = { label -> approver.allows(conversation, "mcp:${definition.domain}:$actionID", "${definition.name} - $label", ActionPolicy.Ask, input) },
        readFile = { path -> readFile(conversation, path) },
        receiveFiles = { files -> saveFiles(conversation, files) },
    )
}

suspend fun ServiceTools.searchPage(conversation: Int, domain: String, query: String, limit: Int, cursor: String?): JsonObject {
    val service = runCatching { services.resolve(domain) }.getOrNull()?.takeIf { it.domain == domain }
        ?: throw OxFunctionError("search_unsupported", "$domain has no available web service. Use Evolve to build and verify its standard search action, then retry this domain.")
    val action = service.action(ServiceDefinition.SEARCH)
        ?: throw OxFunctionError("search_unsupported", "$domain does not expose standard search. Use Evolve to extend and verify its search action, then retry this domain.")
    if (action.flag("requireApproval")) throw OxFunctionError("invalid_contract", "Standard search must be read-only and requireApproval must be false.")
    val maximum = (((action["inputSchema"] as? JsonObject)?.get("properties") as? JsonObject)?.get("limit") as? JsonObject)?.get("maximum")?.let { (it as? JsonPrimitive)?.intOrNull }
    if (maximum == null || maximum !in 1..50) throw OxFunctionError("invalid_contract", "Search limit must declare a maximum from 1 to 50.")
    val input = buildJsonObject {
        put("query", query)
        put("limit", minOf(limit, maximum))
        cursor?.let { put("cursor", it) }
    }
    val frame = debugFrame(conversation, service, service.resolvedBaseUrl(action, input))
    attachServiceIfNeeded(conversation, service.domain)
    if (service.repository == Repository.LOCAL_ID) authorize(conversation, frame.host, null)
    val page = invokeAction(conversation, service, frame, ServiceDefinition.SEARCH, input) as? JsonObject
        ?: throw OxFunctionError("invalid_output", "Search returned invalid results, too many items, or inconsistent coverage")
    val items = page["items"] as? JsonArray
    val coverage = page.string("coverage")
    val next = page["nextCursor"]
    if (items == null || items.size > minOf(limit, maximum) || coverage !in setOf("complete", "partial", "unknown") || page.string("scope").isNullOrEmpty() ||
        items.any { item -> (item as? JsonObject)?.string("title").isNullOrEmpty() } || (next !is JsonNull && next != null && coverage != "partial")) {
        throw OxFunctionError("invalid_output", "Search returned invalid results, too many items, or inconsistent coverage")
    }
    if (cursor != null && (next as? JsonPrimitive)?.contentOrNull == cursor) throw OxFunctionError("invalid_output", "Search cursor did not advance.")
    return JsonObject(page + ("service" to JsonPrimitive("web:${service.domain}")))
}

package ai.openox.ox.runtime.services

import ai.openox.ox.diagnostics.OxLog
import ai.openox.ox.runtime.services.mcp.McpServices
import ai.openox.ox.runtime.services.repository.Repository
import ai.openox.ox.runtime.vm.OxFunctionError
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.add
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonArray
import kotlinx.serialization.json.putJsonObject
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull

data class ServiceMatch(val service: Service, val matchedActionID: String?, val matchedAction: String?)

suspend fun ServiceTools.listServices(conversation: Int, kind: String?): JsonArray {
    if (kind != null && kind !in setOf("web", "api", "ios", "mcp")) throw OxFunctionError("invalid_arguments", "ox.service.list: kind must be 'web', 'api', 'ios', or 'mcp'")
    val attached = attached(conversation)
    return buildJsonArray {
        if (kind == null || kind == "mcp") mcp?.definitions()?.forEach { add(mcp.summary(it, it.domain in attached)) }
        if (kind == null || kind == "api") apis?.services()?.forEach { add(apis.summary(it, it.domain in attached)) }
        if (kind == null || kind == "ios") natives?.services()?.forEach { add(natives.summary(it, it.domain in attached)) }
        if (kind == null || kind == "web") services.entries().forEach { entry ->
            add(entry.definition?.summary(entry.domain in attached) ?: buildJsonObject {
                put("domain", entry.domain)
                put("name", entry.domain)
                put("kind", "web")
                put("login", "unknown")
                put("attached", false)
                put("repository", entry.repository)
                put("manifestPath", entry.manifestPath)
                put("validationError", entry.error)
            })
        }
    }.also { OxLog.info("bridge.service.list", "kind" to (kind ?: "all"), "count" to it.size) }
}

suspend fun ServiceTools.inspectService(conversation: Int, domain: String, cursor: String?): JsonObject {
    if (domain.length > 500) throw OxFunctionError("invalid_arguments", "ox.service.inspect: domain must contain 1-500 characters")
    val attached = attached(conversation)
    return mcpDefinition(domain)?.let { mcp!!.inspect(it, it.domain in attached, cursor) }
        ?: apis?.find(domain)?.let { apis.inspect(it, it.domain in attached, cursor) }
        ?: domain.takeIf { it.startsWith("ios:") }?.let { natives?.find(it) }?.let { natives!!.inspect(it, it.domain in attached) }
        ?: inspectWebService(services.resolve(domain), attached, cursor)
}

private fun inspectWebService(service: ServiceDefinition, attached: Set<String>, cursor: String?): JsonObject {
    val custom = service.actions.filter { it.string("id") !in service.standard }.sortedBy { it.string("id").orEmpty() }
    val start = if (cursor == null) 0 else custom.indexOfFirst { service.qualified(it.string("id").orEmpty()) == cursor }.also {
        if (it < 0) throw OxFunctionError("invalid_argument", "Invalid or stale service inspection cursor. Inspect the same service without cursor to restart pagination")
    } + 1
    val page = custom.drop(start).take(ServiceTools.INSPECT_PAGE)
    return buildJsonObject {
        put("service", service.summary(service.domain in attached))
        putJsonArray("standardActions") { service.standard.forEach { add(it) } }
        putJsonObject("actions") { page.forEach { action -> put(action.string("id").orEmpty(), service.contract(action)) } }
        putJsonArray("secrets") {}
        (service.manifest["auth"] as? JsonArray)?.let { put("auth", it) }
        if (start + page.size < custom.size) page.lastOrNull()?.let { put("nextCursor", service.qualified(it.string("id").orEmpty())) }
    }.also { OxLog.info("bridge.service.inspect", "domain" to service.domain, "count" to page.size, "continued" to (cursor != null)) }
}

suspend fun ServiceTools.createService(conversation: Int, arguments: JsonObject): JsonObject {
    val name = arguments.string("name")?.trim().orEmpty()
    val endpoint = arguments.string("endpoint")
    if (arguments.string("kind") != "mcp" || !arguments.string("domain").isNullOrEmpty() || name.isEmpty() || endpoint == null) {
        throw OxFunctionError("invalid_arguments", "ox.service.create: MCP requires a nonempty name, endpoint, and no domain. Create web/API source with ox.fs under repositories/local/.")
    }
    val saved = (mcp ?: throw OxFunctionError("unavailable", "MCP is unavailable")).save(name, endpoint, arguments.string("transport"), arguments["faviconUrl"], null)
    return mcp.summary(saved, saved.domain in attached(conversation))
}

suspend fun ServiceTools.updateService(conversation: Int, arguments: JsonObject): JsonObject {
    val identifier = arguments.required("domain").trim().lowercase()
    val connection = mcp?.definitions()?.let { all ->
        all.firstOrNull { it.domain == identifier } ?: all.filter { it.name.lowercase() == identifier || it.endpoint.toHttpUrlOrNull()?.host == identifier }.let { matches ->
            if (matches.size > 1) throw OxFunctionError("invalid_arguments", "ox.service.update: multiple MCP services match '$identifier'; use the assigned domain from the saved repositories/local/mcp/<domain>/service.json definition.")
            matches.singleOrNull()
        }
    }
    if (connection != null) return updateMCPService(conversation, connection, arguments)
    val service = runCatching { services.resolve(identifier) }.getOrNull()?.takeIf { it.domain == identifier }
        ?: throw OxFunctionError("not_found", "ox.service.update: service '$identifier' does not exist; use ox.service.create for a new service.")
    val unsupported = (arguments.keys - setOf("purpose", "domain", "name")).sorted()
    if (unsupported.isNotEmpty()) throw OxFunctionError("invalid_arguments", "ox.service.update: unsupported fields for web: ${unsupported.joinToString(", ")}; supported fields: name.")
    val name = arguments.serviceName()
        ?: throw OxFunctionError("invalid_arguments", "ox.service.update: provide a name, or edit Local source with ox.fs under repositories/local/.")
    try {
        services.rename(service.domain, name)
    } catch (error: IllegalStateException) {
        throw OxFunctionError("conflict", error.message ?: "Service preferences changed externally")
    }
    OxLog.info("service.rename", "domain" to service.domain)
    return services.resolve(service.domain).summary(service.domain in attached(conversation))
}

private suspend fun ServiceTools.updateMCPService(conversation: Int, connection: McpServices.Definition, arguments: JsonObject): JsonObject {
    val mcp = mcp!!
    val name = arguments.serviceName()
    val fields = arguments.keys - setOf("purpose", "domain", "name")
    val unsupported = (fields - setOf("endpoint", "transport", "faviconUrl")).sorted()
    if (unsupported.isNotEmpty()) throw OxFunctionError("invalid_arguments", "ox.service.update: unsupported fields for mcp: ${unsupported.joinToString(", ")}; supported fields: endpoint, faviconUrl, name, transport.")
    if (fields.isEmpty()) {
        services.rename(connection.domain, name ?: throw OxFunctionError("invalid_arguments", "ox.service.update: provide a name or connection fields."))
    } else {
        mcp.save(name ?: connection.name, arguments.string("endpoint") ?: connection.endpoint, arguments.string("transport") ?: connection.transport?.raw, arguments["faviconUrl"], connection)
        name?.let { services.rename(connection.domain, it) }
    }
    return mcp.summary(mcp.find(connection.domain) ?: connection, connection.domain in attached(conversation))
}

private fun JsonObject.serviceName(): String? = this["name"]?.let {
    (it as? JsonPrimitive)?.takeIf { value -> value.isString }?.contentOrNull?.trim()?.takeIf(String::isNotEmpty)
        ?: throw OxFunctionError("invalid_arguments", "ox.service.update: name must be a nonempty string.")
}

suspend fun ServiceTools.deleteService(conversation: Int, requested: String): JsonObject {
    val domain = requested.trim().lowercase()
    mcpDefinition(domain)?.let { connection ->
        if (connection.repository != Repository.LOCAL_ID) throw OxFunctionError("permission_denied", "Only Local MCP connections can be removed; repository definitions are read-only.")
        services.deleteLocal(connection.domain)
        mcp!!.forget(connection.domain)
        setAttached(conversation, attached(conversation) - connection.domain)
        return buildJsonObject {
            put("domain", connection.domain)
            put("kind", "mcp")
            put("deleted", true)
        }
    }
    val kind = try {
        services.deleteLocal(domain)
    } catch (error: Repository.Failure) {
        throw OxFunctionError("not_found", error.message ?: "No Local service exists for $domain.")
    }
    val replacement = runCatching { services.resolve(domain) }.getOrNull()?.takeIf { it.domain == domain }
    if (replacement == null) setAttached(conversation, attached(conversation) - domain)
    return buildJsonObject {
        put("domain", domain)
        put("kind", kind.raw)
        put("deleted", true)
        put("source", "local")
        replacement?.let {
            put("replacementRepository", it.repository)
            put("replacementProvenance", it.provenance)
        }
    }
}

suspend fun ServiceTools.attachService(conversation: Int, domain: String): JsonObject {
    val summary = mcpDefinition(domain)?.let { definition ->
        attachServiceIfNeeded(conversation, definition.domain)
        mcp!!.summary(definition, attached = true)
    } ?: apis?.find(domain)?.let { service ->
        attachServiceIfNeeded(conversation, service.domain)
        apis.summary(service, attached = true)
    } ?: domain.takeIf { it.startsWith("ios:") }?.let { natives?.find(it) }?.let { service ->
        attachServiceIfNeeded(conversation, service.domain)
        natives!!.summary(service, attached = true)
    } ?: services.resolve(domain).let { service ->
        attachServiceIfNeeded(conversation, service.domain)
        service.summary(attached = true)
    }
    OxLog.info("bridge.service.attach", "domain" to summary.string("domain"))
    return summary
}

suspend fun ServiceTools.detachService(conversation: Int, requested: String): JsonObject {
    val domain = mcpDefinition(requested)?.domain ?: apis?.find(requested)?.domain
        ?: requested.takeIf { it.startsWith("ios:") }?.let { natives?.find(it)?.domain } ?: services.resolve(requested).domain
    setAttached(conversation, attached(conversation) - domain)
    OxLog.info("bridge.service.detach", "domain" to domain)
    return buildJsonObject {
        put("domain", domain)
        put("detached", true)
    }
}

suspend fun ServiceTools.listAttachedServices(conversation: Int): JsonArray {
    val attached = attached(conversation)
    return buildJsonArray {
        attachedMcp(conversation).forEach { add(mcp!!.summary(it, attached = true)) }
        apis?.services()?.filter { it.domain in attached }?.forEach { add(apis.summary(it, attached = true)) }
        natives?.services()?.filter { it.domain in attached }?.forEach { add(natives.summary(it, attached = true)) }
        attachedServices(conversation).forEach { add(it.summary(attached = true)) }
    }.also { OxLog.info("bridge.service.listAttached", "count" to it.size) }
}

suspend fun ServiceTools.allServices(): List<Service> = buildList {
    mcp?.definitions()?.forEach { add(Service.mcp(it, mcp.summary(it, attached = false).string("login").orEmpty())) }
    apis?.services()?.forEach { add(Service.api(it, apis.name(it), apis.summary(it, attached = false).string("login").orEmpty())) }
    natives?.services()?.forEach { add(Service.native(it, natives.login(it))) }
    catalog().forEach { add(Service.web(it)) }
}

suspend fun ServiceTools.search(query: String): List<ServiceMatch> = withContext(Dispatchers.IO) {
    val all = allServices()
    val byDomain = all.associateBy { it.domain }
    val trimmed = query.trim()
    if (trimmed.isEmpty()) return@withContext all.map { ServiceMatch(it, null, null) }
    val revision = all.joinToString("\n") { service -> "${service.domain}:${service.title}:${service.summary}:${service.exposedActions.hashCode()}" }
    searchIndex.rebuildLexical(all, services.locale(), "${services.locale()}\n$revision")
    val names = services.preferences.names
    val named = all.filter { names[it.domain]?.contains(trimmed, ignoreCase = true) == true }
    val namedDomains = named.map { it.domain }.toSet()
    named.map { ServiceMatch(it, null, null) } + searchIndex.search(trimmed).filter { it.domain !in namedDomains }.mapNotNull { hit ->
        byDomain[hit.domain]?.let { ServiceMatch(it, hit.matchedActionID, hit.matchedAction) }
    }
}

internal suspend fun ServiceTools.mcpDefinition(domain: String): McpServices.Definition? = mcp?.find(domain.trim().removePrefix("mcp:").lowercase())

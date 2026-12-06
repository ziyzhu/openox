package ai.openox.ox.runtime.services

import ai.openox.ox.diagnostics.OxLog
import ai.openox.ox.runtime.services.repository.Repository
import ai.openox.ox.runtime.services.mcp.McpServices
import ai.openox.ox.runtime.services.api.ApiServices
import ai.openox.ox.runtime.services.web.BrowserEventLog
import ai.openox.ox.runtime.services.web.BrowserPages
import ai.openox.ox.runtime.vm.ExecutionBudget
import ai.openox.ox.runtime.vm.Actions
import ai.openox.ox.runtime.vm.OxFunctionError
import android.content.SharedPreferences
import androidx.core.content.edit
import java.util.concurrent.ConcurrentHashMap
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.add
import kotlinx.serialization.json.addJsonObject
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.longOrNull
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonArray
import kotlinx.serialization.json.putJsonObject
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull

fun interface Approver {
    /** Applies the Action's policy; [prompt] null uses the iOS title and disclosure for [action]. */
    suspend fun allows(conversation: Int, action: String, prompt: String?, defaultPolicy: ActionPolicy?, args: JsonElement?): Boolean
}

class ServiceTools(
    private val pages: BrowserPages,
    private val services: Services,
    private val preferences: SharedPreferences,
    private val runtime: () -> String,
    private val approver: Approver,
    /** Saves export bytes as a named conversation file and returns its path, or sends them to the model when filename is null. */
    private val exportFile: suspend (conversation: Int, filename: String?, mimeType: String, bytes: ByteArray) -> String? = { _, _, _, _ -> null },
    private val scratch: (conversation: Int) -> java.io.File = { java.io.File(System.getProperty("java.io.tmpdir") ?: "/tmp") },
    private val mcp: McpServices? = null,
    private val apis: ApiServices? = null,
    /** Reads a Profile or granted-folder file for MCP file inputs. */
    private val readFile: suspend (conversation: Int, path: String) -> ByteArray = { _, _ -> throw OxFunctionError("unavailable", "File transfers are not available") },
    /** Saves MCP result files in the conversation folder, returning their paths. */
    private val saveFiles: suspend (conversation: Int, files: List<ai.openox.ox.runtime.services.mcp.RemoteMCPFile>) -> List<String> = { _, _ -> emptyList() },
) {
    private val trusted = ConcurrentHashMap<Int, MutableSet<String>>()
    private val debugPages = ConcurrentHashMap<String, String>()

    suspend fun resolveExisting(domain: String): ServiceDefinition = services.resolve(domain).also {
        if (it.domain != domain.removePrefix("web:")) throw OxFunctionError("service_not_found", "No service is defined for $domain")
    }

    fun attached(conversation: Int): Set<String> = preferences.getStringSet(key(conversation), emptySet()).orEmpty()

    suspend fun attachedMcp(conversation: Int): List<McpServices.Definition> {
        val domains = attached(conversation)
        return if (domains.isEmpty()) emptyList() else mcp?.definitions().orEmpty().filter { it.domain in domains }
    }

    suspend fun attachedServices(conversation: Int): List<ServiceDefinition> {
        val domains = attached(conversation)
        return if (domains.isEmpty()) emptyList() else services.entries().mapNotNull { it.definition }.filter { it.domain in domains }
    }

    suspend fun catalog(): List<ServiceDefinition> = services.entries().mapNotNull { it.definition }

    suspend fun assign(conversation: Int, domains: List<String>): Set<String> {
        val known = catalog().map { it.domain }.toSet()
        val chosen = domains.filter { it in known }.toSet()
        preferences.edit { putStringSet(key(conversation), chosen) }
        OxLog.info("services.assigned", "conversation" to conversation, "count" to chosen.size)
        return chosen
    }

    suspend fun forget(conversation: Int) {
        trusted.remove(conversation)
        preferences.edit { remove(key(conversation)) }
        pages.release(conversation)
    }

    suspend fun call(conversation: Int, name: String, arguments: JsonObject, budget: ExecutionBudget): JsonElement? = when (name) {
        "ox.web.browser.newPage" -> pages.open(
            conversation, arguments.required("url"),
            if (arguments.string("networkContent") == "embed") BrowserEventLog.NetworkContent.Embed else BrowserEventLog.NetworkContent.Omit,
        )
        "ox.web.browser.events" -> {
            val pageId = arguments.required("pageId")
            authorizePage(conversation, pageId, budget)
            val limit = (arguments["limit"] as? JsonPrimitive)?.intOrNull?.coerceIn(1, 500) ?: 200
            pages.events(conversation, pageId, arguments.string("after"), arguments.string("event")?.let { setOf(eventName(it)) }, limit)
        }
        "ox.web.browser.waitForEvent" -> {
            val pageId = arguments.required("pageId")
            authorizePage(conversation, pageId, budget)
            val timeout = ((arguments["timeoutMs"] as? JsonPrimitive)?.longOrNull ?: DEFAULT_WAIT_MS).coerceIn(100, MAX_WAIT_MS)
            budget.exempt { pages.waitForEvent(conversation, pageId, setOf(eventName(arguments.required("event"))), timeout) }
        }
        "ox.web.browser.readEventBody" -> readEventBody(conversation, arguments, budget)
        "ox.web.browser.addInitScript" -> {
            val pageId = arguments.required("pageId")
            val source = arguments.required("script")
            val domains = (arguments["domains"] as? JsonArray).orEmpty().mapNotNull { (it as? JsonPrimitive)?.contentOrNull?.trim()?.lowercase()?.takeIf(String::isNotEmpty) }.distinct().sorted()
            if (domains.isEmpty() || domains.size > 50 || source.length > 100_000 || domains.any { !INIT_DOMAIN.matches(it) }) {
                throw OxFunctionError("invalid_arguments", "invalid or excessive document-start script")
            }
            domains.map(BrowserPages::site).toSet().sorted().forEach { authorize(conversation, it, budget) }
            pages.addInitScript(conversation, pageId, source, domains)
        }
        "ox.web.browser.screenshot" -> {
            val pageId = arguments.required("pageId")
            authorizePage(conversation, pageId, budget)
            val (url, bitmap) = pages.screenshot(conversation, pageId)
            val prepared = ai.openox.ox.runtime.files.ImagePreparer.prepare(bitmap)
            val file = exportFile(conversation, arguments.string("filename")?.let { name -> if (name.contains('.')) name else "$name.${prepared.fileExtension}" }, prepared.mimeType, prepared.data)
            OxLog.info("browser.screenshot", "page" to pageId, "bytes" to prepared.data.size)
            buildJsonObject {
                put("url", url)
                put("contentType", prepared.mimeType)
                put("width", prepared.width)
                put("height", prepared.height)
                put("bytes", prepared.data.size)
                put("attached", true)
                put("file", file)
            }
        }
        "ox.web.browser.pdf" -> {
            val pageId = arguments.required("pageId")
            authorizePage(conversation, pageId, budget)
            val target = java.io.File(scratch(conversation), "export-${java.util.UUID.randomUUID()}.pdf")
            try {
                val (url, count) = budget.exempt { pages.pdf(conversation, pageId, target) }
                val bytes = target.readBytes()
                val file = exportFile(conversation, arguments.string("filename")?.let { if (it.endsWith(".pdf", true)) it else "$it.pdf" }, "application/pdf", bytes)
                OxLog.info("browser.pdf", "page" to pageId, "pages" to count, "bytes" to bytes.size)
                buildJsonObject {
                    put("url", url)
                    put("contentType", "application/pdf")
                    put("pages", count)
                    put("bytes", bytes.size)
                    put("attached", true)
                    put("file", file)
                }
            } finally {
                target.delete()
            }
        }
        "ox.web.browser.goto" -> pages.navigate(conversation, arguments.required("pageId"), arguments.required("url"))
        "ox.web.browser.reload" -> pages.reload(conversation, arguments.required("pageId"))
        "ox.web.browser.goBack" -> pages.travel(conversation, arguments.required("pageId"), forward = false)
        "ox.web.browser.goForward" -> pages.travel(conversation, arguments.required("pageId"), forward = true)
        "ox.web.browser.waitForURL" -> pages.awaitUrl(
            conversation, arguments.required("pageId"), arguments.string("url"),
            ((arguments["timeoutMs"] as? JsonPrimitive)?.longOrNull ?: DEFAULT_WAIT_MS).coerceIn(100, MAX_WAIT_MS),
        )
        "ox.web.browser.frames" -> buildJsonObject {
            val attached = attached(conversation)
            val known = services.entries().mapNotNull { it.definition }
            putJsonArray("frames") { pages.frames(conversation, arguments.required("pageId")).forEach { add(described(it, known, attached)) } }
            put("framesTruncated", false)
        }
        "ox.web.browser.evaluate" -> {
            val frame = pages.frame(conversation, arguments.required("frameId"))
            authorize(conversation, frame.host, budget)
            pages.evaluate(conversation, frame.id, arguments.required("script"))
        }
        "ox.web.browser.snapshot" -> {
            val frame = pages.frame(conversation, arguments.required("frameId"))
            authorize(conversation, frame.host, budget)
            val attached = attached(conversation)
            val known = services.entries().mapNotNull { it.definition }
            JsonObject(pages.snapshot(conversation, frame.id, arguments.string("selector")) + mapOf(
                "frames" to buildJsonArray { add(described(frame, known, attached)) },
                "framesTruncated" to JsonPrimitive(false),
            ))
        }
        "ox.web.browser.showPage" -> buildJsonObject {
            put("status", if (budget.exempt { pages.present(conversation, arguments.required("pageId")) }) "completed" else "cancelled")
        }
        "ox.web.browser.close" -> buildJsonObject { put("closed", pages.close(conversation, arguments.required("pageId"))) }
        "ox.web.browser.pages" -> buildJsonObject {
            put("pages", pages.list(conversation))
            put("limit", PAGE_LIMIT)
        }
        "ox.service.list" -> {
            val attached = attached(conversation)
            val kind = arguments.string("kind")
            if (kind != null && kind !in setOf("web", "api", "ios", "mcp")) throw OxFunctionError("invalid_arguments", "ox.service.list: kind must be 'web', 'api', 'ios', or 'mcp'")
            buildJsonArray {
                if (kind == null || kind == "mcp") mcp?.definitions()?.forEach { add(mcp.summary(it, it.domain in attached)) }
                if (kind == null || kind == "api") apis?.services()?.forEach { add(apis.summary(it, it.domain in attached)) }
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
            }
        }
        "ox.service.inspect" -> mcpDefinition(arguments.required("domain"))?.let { mcp!!.inspect(it, it.domain in attached(conversation), arguments.string("cursor")) }
            ?: apis?.find(arguments.required("domain"))?.let { apis.inspect(it, it.domain in attached(conversation), arguments.string("cursor")) }
            ?: inspect(conversation, arguments)
        "ox.service.validate" -> services.validate(arguments.required("domain"))
        "ox.service.update" -> update(conversation, arguments)
        "ox.service.delete" -> delete(conversation, arguments)
        "ox.service.create" -> {
            val name = arguments.string("name")?.trim().orEmpty()
            val endpoint = arguments.string("endpoint")
            if (arguments.string("kind") != "mcp" || !arguments.string("domain").isNullOrEmpty() || name.isEmpty() || endpoint == null) {
                throw OxFunctionError("invalid_arguments", "ox.service.create: MCP requires a nonempty name, endpoint, and no domain. Create web/API source with ox.fs under repositories/local/.")
            }
            val saved = (mcp ?: throw OxFunctionError("unavailable", "MCP is unavailable")).save(name, endpoint, arguments.string("transport"), arguments["faviconUrl"], null)
            mcp.summary(saved, saved.domain in attached(conversation))
        }
        "ox.service.attach" -> mcpDefinition(arguments.required("domain"))?.let { definition ->
            attach(conversation, definition.domain)
            mcp!!.summary(definition, attached = true)
        } ?: apis?.find(arguments.required("domain"))?.let { service ->
            attach(conversation, service.domain)
            apis.summary(service, attached = true)
        } ?: run {
            val service = services.resolve(arguments.required("domain"))
            attach(conversation, service.domain)
            service.summary(attached = true)
        }
        "ox.service.detach" -> {
            val domain = mcpDefinition(arguments.required("domain"))?.domain ?: services.resolve(arguments.required("domain")).domain
            preferences.edit { putStringSet(key(conversation), attached(conversation) - domain) }
            buildJsonObject {
                put("domain", domain)
                put("detached", true)
            }
        }
        "ox.service.listAttached" -> buildJsonArray {
            attachedMcp(conversation).forEach { add(mcp!!.summary(it, attached = true)) }
            apis?.services()?.filter { it.domain in attached(conversation) }?.forEach { add(apis.summary(it, attached = true)) }
            attachedServices(conversation).forEach { add(it.summary(attached = true)) }
        }
        "ox.service.invoke" -> budget.exempt { invoke(conversation, arguments) }
        else -> null
    }

    /** Renames any service; other fields belong to MCP connections, as iOS ServiceOperations.updateService. */
    private suspend fun update(conversation: Int, arguments: JsonObject): JsonObject {
        val identifier = arguments.required("domain").trim().lowercase()
        val connection = mcp?.definitions()?.let { all ->
            all.firstOrNull { it.domain == identifier } ?: all.filter { it.name.lowercase() == identifier || it.endpoint.toHttpUrlOrNull()?.host == identifier }.let { matches ->
                if (matches.size > 1) throw OxFunctionError("invalid_arguments", "ox.service.update: multiple MCP services match '$identifier'; use the assigned domain from the saved repositories/local/mcp/<domain>/service.json definition.")
                matches.singleOrNull()
            }
        }
        if (connection != null) {
            val name = arguments["name"]?.let { (it as? JsonPrimitive)?.takeIf { value -> value.isString }?.contentOrNull?.trim()?.takeIf(String::isNotEmpty) ?: throw OxFunctionError("invalid_arguments", "ox.service.update: name must be a nonempty string.") }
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
        val service = runCatching { services.resolve(identifier) }.getOrNull()?.takeIf { it.domain == identifier }
            ?: throw OxFunctionError("not_found", "ox.service.update: service '$identifier' does not exist; use ox.service.create for a new service.")
        val unsupported = (arguments.keys - setOf("purpose", "domain", "name")).sorted()
        if (unsupported.isNotEmpty()) throw OxFunctionError("invalid_arguments", "ox.service.update: unsupported fields for web: ${unsupported.joinToString(", ")}; supported fields: name.")
        val name = arguments["name"]?.let { (it as? JsonPrimitive)?.takeIf { value -> value.isString }?.contentOrNull?.trim()?.takeIf { text -> text.isNotEmpty() } }
            ?: throw OxFunctionError("invalid_arguments", if ("name" in arguments) "ox.service.update: name must be a nonempty string." else "ox.service.update: provide a name, or edit Local source with ox.fs under repositories/local/.")
        try {
            services.rename(service.domain, name)
        } catch (error: IllegalStateException) {
            throw OxFunctionError("conflict", error.message ?: "Service preferences changed externally")
        }
        OxLog.info("service.rename", "domain" to service.domain)
        return services.resolve(service.domain).summary(service.domain in attached(conversation))
    }

    /** Deletes a Local web service; another repository's candidate may become active, as iOS ServiceOperations.deleteService. */
    private suspend fun delete(conversation: Int, arguments: JsonObject): JsonObject {
        val domain = arguments.required("domain").trim().lowercase()
        mcpDefinition(domain)?.let { connection ->
            if (connection.repository != Repository.LOCAL_ID) throw OxFunctionError("permission_denied", "Only Local MCP connections can be removed; repository definitions are read-only.")
            services.deleteLocal(connection.domain)
            mcp!!.forget(connection.domain)
            preferences.edit { putStringSet(key(conversation), attached(conversation) - connection.domain) }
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
        if (replacement == null) preferences.edit { putStringSet(key(conversation), attached(conversation) - domain) }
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

    private suspend fun inspect(conversation: Int, arguments: JsonObject): JsonObject {
        val service = services.resolve(arguments.required("domain"))
        val custom = service.actions.filter { it.string("id") !in service.standard }.sortedBy { it.string("id").orEmpty() }
        val cursor = arguments.string("cursor")
        val start = if (cursor == null) 0 else custom.indexOfFirst { service.qualified(it.string("id").orEmpty()) == cursor }.also {
            if (it < 0) throw OxFunctionError("invalid_argument", "Invalid or stale service inspection cursor. Inspect the same service without cursor to restart pagination")
        } + 1
        val page = custom.drop(start).take(INSPECT_PAGE)
        return buildJsonObject {
            put("service", service.summary(service.domain in attached(conversation)))
            putJsonArray("standardActions") { service.standard.forEach { add(it) } }
            putJsonObject("actions") { page.forEach { action -> put(action.string("id").orEmpty(), service.contract(action)) } }
            putJsonArray("secrets") {}
            (service.manifest["auth"] as? JsonArray)?.let { put("auth", it) }
            if (start + page.size < custom.size) page.lastOrNull()?.let { put("nextCursor", service.qualified(it.string("id").orEmpty())) }
        }
    }

    private suspend fun invoke(conversation: Int, arguments: JsonObject): JsonElement {
        val name = arguments.required("name")
        val parts = name.split(':')
        if (parts.size == 3 && parts[0] == "mcp") return invokeMcp(conversation, parts[1], parts[2], arguments["input"] as? JsonObject ?: JsonObject(emptyMap()))
        if (parts.size == 3 && parts[0] == "api") {
            val service = apis?.find(parts[1]) ?: throw OxFunctionError("service_not_found", "No API service is defined for ${parts[1]}")
            attach(conversation, service.domain)
            val input = arguments["input"] as? JsonObject ?: JsonObject(emptyMap())
            if (parts[2] == "credentialStatus" || parts[2] == "configureCredentials") {
                return apis.standard(conversation, service, parts[2]) {
                    if (!approver.allows(conversation, Actions.serviceLogin, null, null, buildJsonObject { put("domain", service.domain) })) {
                        throw OxFunctionError("permission_denied", "The user did not allow setting up ${service.domain}. Stop and do not retry unless the user asks")
                    }
                }
            }
            return service.invoke(parts[2], input) { label, required ->
                approver.allows(conversation, "api:${service.domain}:${parts[2]}", "${apis.name(service)} - $label", if (required) ActionPolicy.Ask else ActionPolicy.Allow, input)
            }
        }
        if (parts.size != 3 || parts[0] != "web") {
            throw OxFunctionError("unavailable", "Only web service actions named web:<domain>:<action> are available on this device yet")
        }
        val service = services.resolve(parts[1])
        val frameId = arguments.string("frameId")
            ?: throw OxFunctionError("frame_required", "Web service actions require an explicit frameId. Open a page or list its frames and select the matching document")
        val input = arguments["input"] as? JsonObject ?: JsonObject(emptyMap())
        return perform(conversation, service, parts[2], pages.frame(conversation, frameId), input, arguments["session"] as? JsonObject) { label, required ->
            approver.allows(conversation, service.qualified(parts[2]), "${service.name} - $label", if (required) ActionPolicy.Ask else ActionPolicy.Allow, input)
        }
    }

    private suspend fun mcpDefinition(domain: String): McpServices.Definition? = mcp?.find(domain.trim().removePrefix("mcp:").lowercase())

    private suspend fun invokeMcp(conversation: Int, domain: String, actionId: String, input: JsonObject): JsonElement {
        val definition = mcpDefinition(domain) ?: throw OxFunctionError("service_not_found", "No MCP service is defined for $domain")
        attach(conversation, definition.domain)
        if (actionId == "connectionStatus" || actionId == "authorize") {
            return mcp!!.standard(definition, actionId) {
                if (!approver.allows(conversation, Actions.serviceLogin, null, null, buildJsonObject { put("domain", definition.domain) })) {
                    throw OxFunctionError("permission_denied", "The user did not allow authorizing ${definition.name}. Stop and do not retry unless the user asks")
                }
            }
        }
        return mcp!!.invoke(
            definition, actionId, input,
            approve = { label -> approver.allows(conversation, "mcp:${definition.domain}:$actionId", "${definition.name} - $label", ActionPolicy.Ask, input) },
            readFile = { path -> readFile(conversation, path) },
            receiveFiles = { files -> saveFiles(conversation, files) },
        )
    }

    suspend fun invokeFromClient(conversation: Int, domain: String, actionId: String, input: JsonObject, session: JsonObject?, approve: Boolean?): JsonElement {
        val service = services.resolve(domain)
        val action = service.action(actionId) ?: throw OxFunctionError("unknown_action", "web:${service.domain}:$actionId is not defined")
        if (actionId == ServiceDefinition.LOGIN) {
            throw OxFunctionError("unavailable", "Login requires a user interaction. Invoke the service login action through a conversation VM so Ox can present and await its live page")
        }
        val frame = debugFrame(conversation, service, service.resolvedBaseUrl(action, input))
        if (service.repository == Repository.LOCAL_ID) authorizeFromClient(conversation, frame.host, approve)
        return perform(conversation, service, actionId, frame, input, session) { _, required -> !required || approve == true }
    }

    suspend fun searchPage(conversation: Int, domain: String, query: String, limit: Int, cursor: String?): JsonObject {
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
        attach(conversation, service.domain)
        if (service.repository == Repository.LOCAL_ID) authorize(conversation, frame.host, null)
        val page = run(conversation, service, frame, ServiceDefinition.SEARCH, input) as? JsonObject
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

    suspend fun evaluateFromClient(conversation: Int, domain: String, script: String): JsonElement {
        val service = services.resolve(domain)
        val frame = debugFrame(conversation, service, null)
        OxLog.info("service.debugEvaluate", "service" to service.domain, "bytes" to script.length)
        return pages.evaluate(conversation, frame.id, script)
    }

    suspend fun loginState(conversation: Int, domain: String): String {
        val service = services.resolve(domain)
        if (!service.sessions) return "notRequired"
        val known = run(conversation, service, debugFrame(conversation, service, null), ServiceDefinition.LIST_SESSIONS, JsonObject(emptyMap())) as? JsonArray
        return if (known.isNullOrEmpty()) "signedOut" else "signedIn"
    }

    private suspend fun debugFrame(conversation: Int, service: ServiceDefinition, baseUrl: String?): BrowserPages.Frame {
        val existing = debugPages[service.domain]?.let { pageId ->
            runCatching { pages.frames(conversation, pageId).firstOrNull { service.owns(it.host) } }.getOrNull()
        }
        if (existing != null && baseUrl == null) return existing
        val url = baseUrl ?: service.manifest.string("baseUrl") ?: "https://${service.domain}/"
        val opened = pages.open(conversation, url)
        debugPages.put(service.domain, (opened.getValue("pageId") as JsonPrimitive).content)?.let { previous -> runCatching { pages.close(conversation, previous) } }
        return pages.frame(conversation, (opened.getValue("mainFrameId") as JsonPrimitive).content)
    }

    fun forgetDebugPages() = debugPages.clear()

    private fun authorizeFromClient(conversation: Int, host: String, approve: Boolean?) {
        if (approve != true) throw OxFunctionError("permission_denied", "Running scripts on $host requires approve=true")
        trusted.getOrPut(conversation) { ConcurrentHashMap.newKeySet() } += host
    }

    private suspend fun perform(
        conversation: Int,
        service: ServiceDefinition,
        actionId: String,
        frame: BrowserPages.Frame,
        input: JsonObject,
        session: JsonObject?,
        approve: suspend (label: String, required: Boolean) -> Boolean,
    ): JsonElement {
        val name = service.qualified(actionId)
        val action = service.action(actionId)
            ?: throw OxFunctionError("unknown_action", "$name is not defined. Actions: ${service.actions.mapNotNull { it.string("id") }.joinToString(", ")}")
        if (!service.owns(frame.host)) {
            throw OxFunctionError("off_domain", "The frame is on ${frame.host}, outside ${service.domain}. Navigate the page to the action's baseUrl and use its fresh frameId")
        }
        attach(conversation, service.domain)
        if (service.repository == Repository.LOCAL_ID) authorize(conversation, frame.host, null)
        if (!approve(action.string("label") ?: actionId, action.flag("requireApproval"))) {
            throw OxFunctionError("permission_denied", "The user did not allow $name, or its Action policy blocks it. No action was executed. Stop and do not retry unless the user asks")
        }
        val standard = actionId == ServiceDefinition.LIST_SESSIONS || actionId == ServiceDefinition.LOGIN
        if (!standard && (action.flag("requireAuth") || session != null)) {
            if (!service.sessions) throw OxFunctionError("authentication_required", "$name requires authentication, but the service defines no listSessions and login actions")
            val known = run(conversation, service, frame, ServiceDefinition.LIST_SESSIONS, JsonObject(emptyMap())) as? JsonArray
            if (known.isNullOrEmpty() || (session != null && session !in known)) {
                throw OxFunctionError(
                    "authentication_required",
                    "No logged-in session was selected or discovered. No action was executed. Invoke the website's standard login action if needed, show the page with ox.web.browser.showPage, then list sessions again",
                )
            }
        }
        val started = System.nanoTime()
        try {
            return run(conversation, service, frame, actionId, input)
        } finally {
            OxLog.info(
                "service.invoke", "service" to service.domain, "action" to actionId, "repository" to service.repository,
                "durationMs" to (System.nanoTime() - started) / 1_000_000,
            )
        }
    }

    private suspend fun run(conversation: Int, service: ServiceDefinition, frame: BrowserPages.Frame, action: String, input: JsonObject): JsonElement {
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
            return await __oxService.callServiceAction(${JsonPrimitive(action)}, $input);
        """.trimIndent()
        return pages.evaluate(conversation, frame.id, script, ACTION_MS)
    }

    private suspend fun authorizePage(conversation: Int, pageId: String, budget: ExecutionBudget) {
        pages.pageSite(conversation, pageId)?.let { authorize(conversation, it, budget) }
    }

    private fun eventName(name: String): String = name.takeIf { it in BrowserEventLog.NAMES } ?: throw OxFunctionError("invalid_arguments", "Unknown browser event $name")

    /** Request and response bodies, raw or as a JSON shape, as iOS ServiceBrowserActionSession.readEventBody. */
    private suspend fun readEventBody(conversation: Int, arguments: JsonObject, budget: ExecutionBudget): JsonObject {
        val id = arguments.required("id")
        val record = pages.eventRecord(conversation, arguments.required("pageId"), id)
            ?.takeIf { (it["event"] as? JsonPrimitive)?.contentOrNull in setOf("request", "response") }
            ?: throw OxFunctionError("event_unavailable", "The event is unavailable or has no body. Read events again and use a retained request or response event id.")
        (record["site"] as? JsonPrimitive)?.contentOrNull?.let { authorize(conversation, it, budget) }
        if (arguments.string("mode") != "shape") return buildJsonObject {
            put("id", id)
            put("requestBody", record["requestBody"] ?: JsonNull)
            put("responseBody", record["responseBody"] ?: JsonNull)
        }
        return buildJsonObject {
            put("id", id)
            putJsonObject("bodyCoverage") {
                listOf("request", "response").forEach { side ->
                    val text = (record["${side}Body"] as? JsonPrimitive)?.contentOrNull
                    val parsed = text?.let { runCatching { kotlinx.serialization.json.Json.parseToJsonElement(it) }.getOrNull() }
                    val truncated = booleanArrayOf(false)
                    val budgetLeft = intArrayOf(128)
                    this@buildJsonObject.put("${side}Shape", parsed?.let { bodyShape(it, 0, budgetLeft, truncated) } ?: JsonNull)
                    putJsonObject(side) {
                        put("status", if (text == null) "unavailable" else if (parsed == null) "invalid_json" else "json")
                        put("shapeTruncated", truncated[0])
                        put("bodyCompleteness", "unknown")
                    }
                }
            }
        }
    }

    private fun bodyShape(value: JsonElement, depth: Int, budget: IntArray, truncated: BooleanArray): JsonObject {
        if (budget[0] <= 0 || depth >= 5) {
            truncated[0] = true
            return buildJsonObject { put("type", "uninspected") }
        }
        budget[0] -= 1
        return when {
            value is JsonObject -> buildJsonObject {
                put("type", "object")
                putJsonObject("properties") {
                    for (key in value.keys.sorted()) {
                        if (budget[0] <= 0) { truncated[0] = true; break }
                        if (key.length > 256) { truncated[0] = true; continue }
                        put(key, bodyShape(value.getValue(key), depth + 1, budget, truncated))
                    }
                }
            }
            value is JsonArray -> buildJsonObject {
                put("type", "array")
                if (value.size > 5) truncated[0] = true
                val items = mutableListOf<JsonObject>()
                for (item in value.take(5)) {
                    if (budget[0] <= 0) { truncated[0] = true; break }
                    bodyShape(item, depth + 1, budget, truncated).let { if (it !in items) items += it }
                }
                put("items", JsonArray(items))
            }
            value is JsonNull -> buildJsonObject { put("type", "null") }
            value is JsonPrimitive && value.isString -> buildJsonObject { put("type", "string") }
            value is JsonPrimitive && value.booleanOrNull != null -> buildJsonObject { put("type", "boolean") }
            else -> buildJsonObject { put("type", "number") }
        }
    }

    private suspend fun authorize(conversation: Int, host: String, budget: ExecutionBudget?) {
        val sites = trusted.getOrPut(conversation) { ConcurrentHashMap.newKeySet() }
        if (host in sites) return
        val action = Actions.browserSite(host)
        val allowed = if (budget != null) budget.exempt { approver.allows(conversation, action, null, ActionPolicy.Ask, null) }
        else approver.allows(conversation, action, null, ActionPolicy.Ask, null)
        if (!allowed) throw OxFunctionError("permission_denied", "The user did not allow access to $host. Stop and do not retry unless the user asks")
        sites += host
    }

    private fun attach(conversation: Int, domain: String) {
        val current = attached(conversation)
        if (domain !in current) preferences.edit { putStringSet(key(conversation), current + domain) }
    }

    private fun described(frame: BrowserPages.Frame, known: List<ServiceDefinition>, attached: Set<String>) = buildJsonObject {
        val owner = known.filter { it.owns(frame.host) }.maxByOrNull { it.domain.length }
        put("id", frame.id)
        put("parentId", null as String?)
        put("origin", frame.origin)
        put("isMainFrame", true)
        put("serviceID", owner?.let { "web:${it.domain}" })
        put("attached", owner != null && owner.domain in attached)
    }

    private fun key(conversation: Int) = "services.$conversation"

    private fun JsonObject.required(key: String): String =
        string(key)?.takeIf { it.isNotBlank() } ?: throw OxFunctionError("invalid_argument", "Provide $key")

    private companion object {
        val INIT_DOMAIN = Regex("^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$")
        const val PAGE_LIMIT = 8
        const val INSPECT_PAGE = 10
        const val DEFAULT_WAIT_MS = 15_000L
        const val MAX_WAIT_MS = 120_000L
        const val ACTION_MS = 120_000L
    }
}

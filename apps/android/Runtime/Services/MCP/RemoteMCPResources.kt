package ai.openox.ox.runtime.services.mcp

import ai.openox.ox.diagnostics.OxLog
import ai.openox.ox.runtime.services.repository.MCPCatalogManifest
import ai.openox.ox.runtime.services.repository.Repository
import ai.openox.ox.runtime.services.repository.saveMCPService
import ai.openox.ox.runtime.vm.OxFunctionError
import java.io.File
import java.util.concurrent.ConcurrentHashMap
import kotlinx.coroutines.sync.withLock
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.add
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonArray
import kotlinx.serialization.json.putJsonObject
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import okhttp3.OkHttpClient

/**
 * MCP services selected from the Profile's repositories: snapshots, inspection, invocation and Local connection
 * management, as iOS ServiceManager's MCP paths and ServiceOperations create/update/delete.
 */
class McpServices(
    private val repository: Repository,
    private val oauth: RemoteMCPOAuth,
    private val http: OkHttpClient,
    private val names: () -> Map<String, String>,
    private val locale: () -> String? = { null },
) {
    data class Definition(val domain: String, val name: String, val description: String?, val endpoint: String, val transport: RemoteMCPTransport?, val faviconUrl: String?, val repository: String, val provenance: String)

    private val connections = ConcurrentHashMap<String, RemoteMCPService>()

    suspend fun definitions(): List<Definition> = repository.monoRepository().active.filterValues { it.kind == Repository.ServiceKind.Mcp }.mapNotNull { (id, source) ->
        val manifest = runCatching { Json.parseToJsonElement(File(source.root, "service.json").readText()) as JsonObject }.getOrNull()
            ?.let(MCPCatalogManifest::decode)?.takeIf { it.id == id && it.isValid }?.localized(locale())
            ?: run {
                OxLog.error("ServiceManager.listMCPServices.invalid", "id" to id)
                return@mapNotNull null
            }
        Definition(
            id, names()[id] ?: manifest.name, manifest.description, manifest.endpoint, manifest.transport,
            manifest.faviconUrl, source.repositoryID, source.provenance.raw,
        )
    }.sortedBy { it.domain }

    suspend fun find(domain: String): Definition? = definitions().firstOrNull { it.domain == domain.removePrefix("mcp:") }

    fun connection(definition: Definition): RemoteMCPService = connections.getOrPut(definition.domain) { RemoteMCPService(definition.endpoint, definition.transport, oauth, http) }
        .let { existing -> if (existing.endpoint == definition.endpoint) existing else RemoteMCPService(definition.endpoint, definition.transport, oauth, http).also { connections[definition.domain] = it } }

    fun summary(definition: Definition, attached: Boolean, auth: RemoteMCPService.Auth? = connections[definition.domain]?.auth) = buildJsonObject {
        put("domain", definition.domain)
        put("name", definition.name)
        put("description", definition.description ?: "Remote MCP server at ${definition.endpoint.toHttpUrlOrNull()?.host ?: definition.endpoint}")
        put("kind", "mcp")
        put("login", when (auth) {
            RemoteMCPService.Auth.NotRequired -> "notRequired"
            RemoteMCPService.Auth.Authorized -> "authorized"
            RemoteMCPService.Auth.AuthorizationRequired -> "notAuthorized"
            null -> "unknown"
        })
        put("attached", attached)
        put("endpoint", definition.endpoint)
        put("transport", definition.transport?.raw ?: "auto")
        put("repository", definition.repository)
        put("repositoryProvenance", definition.provenance)
        put("faviconUrl", definition.faviconUrl)
        put("manifestPath", "repositories/${definition.repository}/mcp/${definition.domain}/service.json")
    }

    /** Tool contracts as iOS builds them from tools/list: every tool asks for approval and accepts file path references. */
    fun actions(descriptor: RemoteMCPDescriptor): List<JsonObject> = descriptor.tools.map { tool ->
        buildJsonObject {
            put("id", tool.name)
            put("label", tool.title)
            put("description", tool.description)
            put("inputSchema", RemoteMCPAttachments.inputSchema(tool.inputSchema))
            put("outputSchema", tool.outputSchema ?: JsonObject(emptyMap()))
            put("requireApproval", true)
            put("requireAuth", false)
        }
    }

    suspend fun inspect(definition: Definition, attached: Boolean, cursor: String?): JsonObject {
        val connection = connection(definition)
        val descriptor = try {
            connection.resolve()
        } catch (error: RemoteMCPError) {
            throw OxFunctionError(
                "capabilities_unavailable",
                "${error.message} Invoke the service's standard setup action if authorization is required; otherwise inspect the source or connection error. Failure does not establish that the service has no actions.",
            )
        }
        val actions = actions(descriptor).sortedBy { it.text("id") }
        val start = if (cursor == null) 0 else actions.indexOfFirst { "mcp:${definition.domain}:${it.text("id")}" == cursor }.also {
            if (it < 0) throw OxFunctionError("invalid_argument", "Invalid or stale service inspection cursor. Inspect the same service without cursor to restart pagination.")
        } + 1
        val page = actions.drop(start).take(PAGE)
        return buildJsonObject {
            put("service", summary(definition, attached, connection.auth))
            putJsonArray("standardActions") {
                add("connectionStatus")
                add("authorize")
            }
            putJsonObject("actions") {
                page.forEach { action ->
                    put(action.text("id").orEmpty(), buildJsonObject {
                        action.text("description")?.let { put("description", it) }
                        put("requireAuth", false)
                        put("requireApproval", true)
                        put("inputSchema", action["inputSchema"] ?: JsonNull)
                        put("outputSchema", action["outputSchema"] ?: JsonNull)
                    })
                }
            }
            putJsonArray("secrets") {}
            if (!descriptor.files.isEmpty) putJsonObject("files") {
                put("path", "services/${definition.domain}/")
                put("resources", descriptor.files.resources)
                put("skills", descriptor.files.skills)
            }
            if (start + page.size < actions.size) page.lastOrNull()?.let { put("nextCursor", "mcp:${definition.domain}:${it.text("id")}") }
        }
    }

    /** connectionStatus and authorize, as iOS invokeStandardServiceAction for MCP. */
    suspend fun standard(definition: Definition, actionId: String, approve: suspend () -> Unit): JsonObject {
        val connection = connection(definition)
        if (actionId == "connectionStatus") {
            val state = when (try { connection.checkAccess() } catch (error: RemoteMCPError) { throw OxFunctionError("connection_failed", error.message ?: "The MCP server could not be reached") }) {
                RemoteMCPService.Auth.NotRequired -> "notRequired"
                RemoteMCPService.Auth.Authorized -> "authorized"
                RemoteMCPService.Auth.AuthorizationRequired -> "authorizationRequired"
            }
            return buildJsonObject { put("state", state) }
        }
        approve()
        val before = runCatching { connection.checkAccess() }.getOrNull()
        if (before == RemoteMCPService.Auth.NotRequired) return buildJsonObject {
            put("completed", true)
            put("completion", "notRequired")
            put("state", "notRequired")
        }
        try {
            connection.authorize()
        } catch (error: RemoteMCPError) {
            throw OxFunctionError("handoff_incomplete", "Authorization did not finish: ${error.message} Tell the user authorization was not completed. Do not reopen it automatically.")
        }
        return buildJsonObject {
            put("completed", true)
            put("completion", "authorized")
            put("state", "authorized")
        }
    }

    suspend fun invoke(definition: Definition, actionId: String, input: JsonObject, approve: suspend (label: String) -> Boolean, readFile: suspend (String) -> ByteArray, receiveFiles: suspend (List<RemoteMCPFile>) -> List<String>): JsonElement {
        val connection = connection(definition)
        val descriptor = try {
            connection.resolve()
        } catch (error: RemoteMCPError) {
            throw OxFunctionError(if (error.authorization != null) "authentication_required" else "capabilities_unavailable", error.message ?: "The MCP server is unavailable")
        }
        val action = actions(descriptor).firstOrNull { it.text("id") == actionId }
            ?: throw OxFunctionError("unknown_action", "mcp:${definition.domain}:$actionId is not defined. Actions: ${descriptor.tools.joinToString(", ") { it.name }}")
        if (!approve(action.text("label") ?: actionId)) throw OxFunctionError("permission_denied", "The user did not allow mcp:${definition.domain}:$actionId, or its Action policy blocks it. No action was executed. Stop and do not retry unless the user asks")
        val result = try {
            connection.invoke(actionId, input, action["inputSchema"] ?: JsonObject(emptyMap()), action["outputSchema"], readFile)
        } catch (error: RemoteMCPError) {
            throw OxFunctionError(if (error.authorization != null) "authentication_required" else "tool_failed", error.message ?: "The MCP tool failed")
        }
        val saved = receiveFiles(result.files)
        if (saved.isEmpty()) return result.value
        return buildJsonObject {
            put("result", result.value)
            putJsonArray("files") { saved.forEach { add(it) } }
        }
    }

    /** Saves a Local MCP connection without connecting, assigning a domain from the endpoint host, as iOS connectRemoteMCP. */
    suspend fun save(name: String, rawEndpoint: String, transport: String?, faviconUrl: JsonElement?, replacing: Definition?): Definition {
        val endpoint = try {
            RemoteMCPService.endpoint(rawEndpoint)
        } catch (error: RemoteMCPError) {
            throw OxFunctionError("invalid_arguments", error.message ?: "Enter a public HTTPS MCP endpoint.")
        }
        if (transport != null && transport != "auto" && RemoteMCPTransport.of(transport) == null) throw OxFunctionError("invalid_arguments", "MCP transport must be 'auto', 'streamable-http', or 'sse'.")
        val favicon = when (faviconUrl) {
            null -> replacing?.faviconUrl
            is JsonNull -> null
            else -> (faviconUrl as? JsonPrimitive)?.contentOrNull?.takeIf { it.toHttpUrlOrNull()?.isHttps == true } ?: throw OxFunctionError("invalid_arguments", "MCP faviconUrl must be an HTTPS URL or null.")
        }
        val existing = definitions()
        if (replacing != null) {
            if (replacing.repository != Repository.LOCAL_ID) throw OxFunctionError("permission_denied", "ox.service.update: repository MCP definitions are read-only; copy the service to Local before editing it.")
            if (existing.any { it.endpoint == endpoint && it.domain != replacing.domain }) throw OxFunctionError("invalid_arguments", "An MCP service already uses this endpoint.")
        } else existing.firstOrNull { it.endpoint == endpoint }?.let { return it }
        val domain = replacing?.domain ?: MCPCatalogManifest.identifier(endpoint, existing.map { it.domain }.toSet() + repository.monoRepository().active.keys)
        val manifest = MCPCatalogManifest(
            id = domain,
            name = name,
            endpoint = endpoint,
            faviconUrl = favicon,
            transport = RemoteMCPTransport.of(transport) ?: replacing?.transport?.takeIf { transport == null },
        ).encoded()
        repository.lock.withLock { repository.saveMCPService(domain, manifest, creating = replacing == null) }
        if (replacing != null && replacing.endpoint != endpoint) {
            connections.remove(domain)?.remove()
        } else connections.remove(domain)
        OxLog.info("mcp.save", "id" to domain, "updated" to (replacing != null))
        return find(domain) ?: throw OxFunctionError("unavailable", "The MCP connection was saved but could not be loaded")
    }

    fun forget(domain: String) {
        connections.remove(domain)?.remove()
    }

    suspend fun resources(definition: Definition, cursor: String?): Pair<List<JsonElement>, String?> =
        connection(definition).withClient { it.page("resources/list", "resources", cursor) }

    suspend fun readResource(definition: Definition, uri: String): List<JsonElement> = connection(definition).withClient { it.readResource(uri) }

    private fun JsonObject.text(key: String) = (this[key] as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull

    companion object {
        private const val PAGE = 10
    }
}

object RemoteMCPResourcePath {
    const val value = "~value"
    private const val maximumComponentBytes = 200
    private const val maximumPathBytes = 3_000
    private const val unreserved = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_.!$&'()*+,;=:@"

    fun components(uri: String): List<String> {
        val colon = uri.indexOf(':')
        if (colon <= 0) return listOf("~opaque", encode(uri))
        val scheme = uri.take(colon).lowercase()
        val remainder = uri.drop(colon + 1)
        val mark = remainder.indexOfFirst { it == '?' || it == '#' }.let { if (it < 0) remainder.length else it }
        val rest = remainder.take(mark)
        val suffix = remainder.drop(mark)
        val parts = if (rest.startsWith("//")) {
            val body = rest.drop(2)
            val authority = body.substringBefore('/')
            val path = body.drop(authority.length).trimStart('/')
            listOf(scheme, if (authority.isEmpty()) "~empty" else encode(authority)) +
                if (path.isEmpty()) emptyList() else path.split('/').map { if (it.isEmpty()) "~empty" else encode(it) }
        } else listOf(scheme, "~opaque", if (rest.isEmpty()) "~empty" else encode(rest))
        val suffixed = if (suffix.isEmpty()) parts else parts.dropLast(1) + (parts.last() + "~suffix" + encode(suffix))
        val bounded = suffixed.map { if (it.toByteArray().size > maximumComponentBytes) "~sha256-" + digest(it) else it }
        return if (bounded.joinToString("/").toByteArray().size > maximumPathBytes) listOf(scheme, "~sha256-" + digest(uri)) else bounded
    }

    fun encode(text: String): String {
        if (text == ".") return "%2E"
        if (text == "..") return "%2E%2E"
        val encoded = text.toByteArray().joinToString("") { byte ->
            val code = byte.toInt() and 0xFF
            if (code < 0x80 && code.toChar() in unreserved) code.toChar().toString() else "%%%02X".format(code)
        }
        return if (encoded.startsWith('.')) "%2E" + encoded.drop(1) else encoded
    }

    fun digest(text: String): String = sha256Hex(text.toByteArray())

    fun skillName(value: String?): String? = value?.takeIf { it.length in 1..64 && Regex("^[a-z0-9][a-z0-9_-]*$").matches(it) }
}

data class RemoteMCPResourceEntry(val uri: String, val mimeType: String?, val size: Int?, val digest: String?)

object RemoteMCPResourceContent {
    private val pretty = Json { prettyPrint = true }

    fun data(contents: List<JsonElement>, uri: String): ByteArray {
        if (contents.isEmpty()) throw RemoteMCPError("MCP protocol error: resources/read returned no content")
        val part = contents.singleOrNull() as? JsonObject
        if (part != null) {
            (part["text"] as? JsonPrimitive)?.contentOrNull?.let { return it.toByteArray() }
            (part["blob"] as? JsonPrimitive)?.contentOrNull?.let { blob ->
                return runCatching { java.util.Base64.getDecoder().decode(blob) }.getOrElse { throw RemoteMCPError("MCP protocol error: resource blob is not Base64") }
            }
            throw RemoteMCPError("MCP protocol error: resource content has neither text nor blob")
        }
        return (pretty.encodeToString(JsonElement.serializer(), sorted(kotlinx.serialization.json.JsonArray(contents))) + "\n").toByteArray()
    }

    fun verify(data: ByteArray, entry: RemoteMCPResourceEntry) {
        if (entry.size != null && entry.size != data.size) throw RemoteMCPError("MCP protocol error: skill file size does not match its manifest")
        val expected = entry.digest ?: return
        if (expected.lowercase() != "sha256:" + sha256Hex(data)) throw RemoteMCPError("MCP protocol error: skill file digest does not match its manifest")
    }

    private fun sorted(value: JsonElement): JsonElement = when (value) {
        is JsonObject -> JsonObject(value.toSortedMap().mapValues { sorted(it.value) })
        is kotlinx.serialization.json.JsonArray -> kotlinx.serialization.json.JsonArray(value.map(::sorted))
        else -> value
    }
}

private fun sha256Hex(data: ByteArray): String = java.security.MessageDigest.getInstance("SHA-256").digest(data).joinToString("") { "%02x".format(it) }

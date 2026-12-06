package ai.openox.ox.runtime.services.mcp

import ai.openox.ox.diagnostics.LogPrivacy
import ai.openox.ox.diagnostics.OxLog
import ai.openox.ox.platform.models.JSONSchemaValidator
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.put
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import okhttp3.OkHttpClient

/** One saved MCP connection: tool discovery, OAuth, and tool calls on a short-lived client, as iOS RemoteMCPService. */
class RemoteMCPService(val endpoint: String, private val transport: RemoteMCPTransport?, private val oauth: RemoteMCPOAuth, private val http: OkHttpClient) {
    enum class Auth { NotRequired, Authorized, AuthorizationRequired }

    @Volatile var descriptor: RemoteMCPDescriptor? = null
        private set
    @Volatile var requiresAuthorization = false
        private set
    @Volatile var isAuthorized = false
        private set
    private val lock = Mutex()

    val auth: Auth get() = if (!requiresAuthorization) Auth.NotRequired else if (isAuthorized) Auth.Authorized else Auth.AuthorizationRequired

    /** Connects once with the stored token to report authorization, without prompting, as iOS checkAccess. */
    suspend fun checkAccess(): Auth {
        val token = oauth.configuredAccessToken(endpoint)
        val probe = RemoteMCPClient(endpoint, transport, token, http)
        return try {
            probe.connect()
            if (token == null) Auth.NotRequired else Auth.Authorized
        } catch (error: RemoteMCPError) {
            if (error.authorization != null) Auth.AuthorizationRequired else throw error
        } finally {
            probe.disconnect()
        }
    }

    suspend fun resolve(allowsAuthorization: Boolean = false, refresh: Boolean = false): RemoteMCPDescriptor = lock.withLock {
        descriptor?.takeIf { !refresh }?.let { return@withLock it }
        val (client, found) = open(allowsAuthorization)
        client.disconnect()
        descriptor = found
        OxLog.info("mcp.connect", "id" to found.id, "endpoint" to LogPrivacy.url(endpoint), "tools" to found.tools.size, "auth" to auth.name)
        found
    }

    suspend fun authorize(): RemoteMCPDescriptor {
        val current = descriptor ?: return resolve(allowsAuthorization = true)
        val token = if (oauth.hasCredential(endpoint)) oauth.reauthorize(endpoint) else oauth.authorize(endpoint, RemoteMCPAuthorizationChallenge(null))
        val validation = RemoteMCPClient(endpoint, current.transport, token, http)
        val validated = try {
            validation.connect()
        } finally {
            validation.disconnect()
        }
        if (validated.id != current.id) throw RemoteMCPError.invalidResponse
        requiresAuthorization = true
        isAuthorized = true
        descriptor = validated
        OxLog.info("mcp.authorize.completed", "id" to current.id)
        return validated
    }

    /** Validates input, calls the tool, and validates output, refreshing the token once on 401, as iOS RemoteMCPService.invoke. */
    suspend fun invoke(tool: String, args: JsonElement, inputSchema: JsonElement, outputSchema: JsonElement?, readFile: suspend (String) -> ByteArray): RemoteMCPToolResult {
        val wireSchema = (descriptor ?: resolve()).tools.firstOrNull { it.name == tool }?.inputSchema ?: throw RemoteMCPError("MCP protocol error: tool input schema is unavailable")
        val violations = JSONSchemaValidator.validate(args, inputSchema, emptyMap())
        if (violations.isNotEmpty()) throw RemoteMCPError("Invalid input for $tool: ${JSONSchemaValidator.describe(violations)}")
        val wire = RemoteMCPAttachments.arguments(args, wireSchema, readFile)
        val wireViolations = JSONSchemaValidator.validate(wire, wireSchema, emptyMap())
        if (wireViolations.isNotEmpty()) throw RemoteMCPError("Invalid input for $tool: ${JSONSchemaValidator.describe(wireViolations)}")
        var (client, _) = open(allowsAuthorization = false)
        try {
            val result = try {
                client.callTool(tool, wire)
            } catch (error: RemoteMCPError) {
                if (error.authorization == null) throw error
                requiresAuthorization = true
                val token = oauth.accessToken(endpoint, forceRefresh = true) ?: throw error
                client.disconnect()
                client = RemoteMCPClient(endpoint, descriptor?.transport ?: transport, token, http)
                client.connect()
                client.callTool(tool, wire)
            }
            if (outputSchema is JsonObject && outputSchema.isNotEmpty()) {
                val outputViolations = JSONSchemaValidator.validate(result.value, outputSchema, emptyMap())
                if (outputViolations.isNotEmpty()) throw RemoteMCPError("Invalid output from $tool: ${JSONSchemaValidator.describe(outputViolations)}")
            }
            isAuthorized = requiresAuthorization
            OxLog.info("mcp.invoke.completed", "tool" to tool, "files" to result.files.size)
            return result
        } finally {
            client.disconnect()
        }
    }

    suspend fun <T> withClient(body: suspend (RemoteMCPClient) -> T): T {
        val (client, _) = open(allowsAuthorization = false)
        try {
            return body(client)
        } finally {
            client.disconnect()
        }
    }

    fun remove() {
        oauth.clear(endpoint)
        descriptor = null
        requiresAuthorization = false
        isAuthorized = false
    }

    private suspend fun open(allowsAuthorization: Boolean): Pair<RemoteMCPClient, RemoteMCPDescriptor> {
        if (!allowsEndpoint(endpoint)) throw RemoteMCPError("Enter a public HTTPS MCP endpoint.")
        val token = runCatching { oauth.accessToken(endpoint) }.getOrNull()
        requiresAuthorization = oauth.hasCredential(endpoint)
        var client = RemoteMCPClient(endpoint, descriptor?.transport ?: transport, token, http)
        val found = try {
            client.connect().also { isAuthorized = token != null }
        } catch (error: RemoteMCPError) {
            val challenge = error.authorization ?: throw error
            requiresAuthorization = true
            val refreshed = if (token != null) runCatching { oauth.accessToken(endpoint, forceRefresh = true) }.getOrNull() else null
            val next = refreshed ?: if (allowsAuthorization) oauth.authorize(endpoint, challenge) else throw error
            client = RemoteMCPClient(endpoint, descriptor?.transport ?: transport, next, http)
            try {
                client.connect().also { isAuthorized = true }
            } catch (retry: RemoteMCPError) {
                val again = retry.authorization ?: throw retry
                if (!allowsAuthorization) throw retry
                client = RemoteMCPClient(endpoint, descriptor?.transport ?: transport, oauth.authorize(endpoint, again), http)
                client.connect().also { isAuthorized = true }
            }
        }
        if (!requiresAuthorization) requiresAuthorization = oauth.advertisesAuthorization(endpoint)
        if (!requiresAuthorization) isAuthorized = true
        return client to found
    }

    companion object {
        /** Normalizes a user endpoint to a public HTTPS URL, as iOS RemoteMCPService.endpoint. */
        fun endpoint(raw: String): String {
            val trimmed = raw.trim()
            val normalized = if (Regex("^[A-Za-z][A-Za-z0-9+.-]*://").containsMatchIn(trimmed)) trimmed else "https://$trimmed"
            if (!allowsEndpoint(normalized)) throw RemoteMCPError("Enter a public HTTPS MCP endpoint.")
            return normalized
        }

        fun allowsEndpoint(value: String): Boolean = value.toHttpUrlOrNull()?.let {
            (it.isHttps || allowsDevelopmentHttp(it.host)) && it.username.isEmpty() && it.fragment == null && !it.host.endsWith(".local")
        } == true

        /** Debug builds also allow loopback HTTP, as iOS allows it in simulator builds. */
        private fun allowsDevelopmentHttp(host: String) = ai.openox.ox.BuildConfig.DEBUG && host in setOf("127.0.0.1", "localhost")
    }
}

/** Accepts {path} references for base64 tool inputs and sends file bytes, as iOS RemoteMCPAttachments. */
object RemoteMCPAttachments {
    const val MAX_BYTES = 2 * 1024 * 1024
    const val MAX_FILES = 4

    fun inputSchema(schema: JsonElement): JsonElement {
        val fields = (schema as? JsonObject)?.toMutableMap() ?: return schema
        if (fields.text("type") == "string" && fields.text("contentEncoding") == "base64") {
            return buildJsonObject {
                put("description", "Explicit binary transfer: supply {path: \"artifacts/photo.png\"} to read an authorized Profile file or granted folder file and send its bytes to this MCP server. Never print or construct base64 in model text. At most four files and 2 MiB combined per call. " + fields.text("description").orEmpty())
                put("anyOf", JsonArray(listOf(schema, buildJsonObject {
                    put("type", "object")
                    put("properties", buildJsonObject { put("path", buildJsonObject { put("type", "string"); put("minLength", 1); put("maxLength", 4096) }) })
                    put("required", JsonArray(listOf(JsonPrimitive("path"))))
                    put("additionalProperties", false)
                })))
            }
        }
        (fields["properties"] as? JsonObject)?.let { children -> fields["properties"] = JsonObject(children.mapValues { inputSchema(it.value) }) }
        listOf("items", "additionalProperties").forEach { key -> (fields[key] as? JsonObject)?.let { fields[key] = inputSchema(it) } }
        listOf("anyOf", "oneOf").forEach { key -> (fields[key] as? JsonArray)?.let { fields[key] = JsonArray(it.map(::inputSchema)) } }
        return JsonObject(fields)
    }

    suspend fun arguments(value: JsonElement, schema: JsonElement, readFile: suspend (String) -> ByteArray): JsonElement {
        var count = 0
        var bytes = 0
        suspend fun encode(value: JsonElement, schema: JsonElement, depth: Int): JsonElement {
            if (depth >= 64) throw RemoteMCPError("MCP protocol error: attachment input is too deeply nested")
            val fields = schema as? JsonObject ?: return value
            if (fields.text("type") == "string" && fields.text("contentEncoding") == "base64" && value is JsonObject) {
                val path = (value["path"] as? JsonPrimitive)?.contentOrNull
                if (value.size != 1 || path.isNullOrEmpty()) throw RemoteMCPError("MCP protocol error: binary file references require only a path")
                if (++count > MAX_FILES) throw RemoteMCPError("MCP protocol error: at most four file transfers per call")
                val data = readFile(path)
                bytes += data.size
                if (data.isEmpty() || bytes > MAX_BYTES) throw RemoteMCPError("MCP protocol error: file transfers exceed the combined 2 MiB limit or contain an empty file")
                return JsonPrimitive(java.util.Base64.getEncoder().encodeToString(data))
            }
            for (key in listOf("anyOf", "oneOf")) {
                val selected = (fields[key] as? JsonArray)?.firstOrNull { JSONSchemaValidator.validate(value, inputSchema(it), emptyMap()).isEmpty() }
                if (selected != null) return encode(value, selected, depth + 1)
            }
            if (value is JsonObject) {
                val properties = fields["properties"] as? JsonObject
                val additional = fields["additionalProperties"] as? JsonObject
                return JsonObject(value.mapValues { (key, child) -> (properties?.get(key) ?: additional)?.let { encode(child, it, depth + 1) } ?: child })
            }
            if (value is JsonArray) fields["items"]?.let { items -> return JsonArray(value.map { encode(it, items, depth + 1) }) }
            return value
        }
        return encode(value, schema, 0)
    }

    private fun Map<String, JsonElement>.text(key: String) = (this[key] as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull
}

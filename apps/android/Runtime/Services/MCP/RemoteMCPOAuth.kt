package ai.openox.ox.runtime.services.mcp

import ai.openox.ox.diagnostics.LogPrivacy
import ai.openox.ox.diagnostics.OxLog
import ai.openox.ox.runtime.agent.llm.auth.OAuthSupport
import ai.openox.ox.runtime.credentials.ProviderKeys
import android.net.Uri
import androidx.core.net.toUri
import java.io.IOException
import java.security.MessageDigest
import java.util.UUID
import java.util.concurrent.TimeUnit
import kotlin.coroutines.resume
import kotlin.coroutines.resumeWithException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.doubleOrNull
import okhttp3.Call
import okhttp3.Callback
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.Response

/** The resource_metadata and scope parameters of a WWW-Authenticate challenge. */
class RemoteMCPAuthorizationChallenge(header: String?) {
    val resourceMetadataUrl: String? = parameter("resource_metadata", header)
    val scope: String? = parameter("scope", header)

    private fun parameter(name: String, header: String?): String? {
        header ?: return null
        val match = Regex("""(?:^|[,\s])${Regex.escape(name)}=(?:"([^"]*)"|([^,\s]+))""", RegexOption.IGNORE_CASE).find(header) ?: return null
        return match.groupValues.drop(1).firstOrNull { it.isNotEmpty() }
    }
}

/**
 * OAuth for remote MCP servers: protected-resource and authorization-server discovery, dynamic client registration,
 * PKCE authorization through the browser, and token refresh, as iOS RemoteMCPOAuth. Credentials stay in the
 * Keystore-encrypted store, keyed by the endpoint.
 */
class RemoteMCPOAuth(private val keys: ProviderKeys, http: OkHttpClient, private val present: suspend (authorize: Uri, redirect: String) -> Uri?) {
    @Serializable
    private data class Server(val resource: String, val issuer: String, val authorizationEndpoint: String, val tokenEndpoint: String, val registrationEndpoint: String? = null, val scope: String? = null)

    @Serializable
    private data class Registration(val clientID: String, val clientSecret: String? = null, val tokenEndpointAuthMethod: String = "none")

    @Serializable
    private data class Tokens(val accessToken: String, val refreshToken: String? = null, val tokenType: String, val expiresAt: Long? = null, val scope: String? = null) {
        val needsRefresh: Boolean get() = expiresAt?.let { it <= System.currentTimeMillis() + 60_000 } ?: false
    }

    @Serializable
    private data class Credential(val server: Server, val registration: Registration, val tokens: Tokens? = null)

    private val client = http.newBuilder().followRedirects(false).followSslRedirects(false).cookieJar(okhttp3.CookieJar.NO_COOKIES)
        .readTimeout(30, TimeUnit.SECONDS).callTimeout(60, TimeUnit.SECONDS).build()
    private val json = Json { ignoreUnknownKeys = true; explicitNulls = false }
    private val refreshing = Mutex()

    suspend fun accessToken(endpoint: String, forceRefresh: Boolean = false): String? = refreshing.withLock {
        val credential = load(endpoint) ?: return@withLock null
        val tokens = credential.tokens ?: return@withLock null
        if (!forceRefresh && !tokens.needsRefresh) return@withLock tokens.accessToken
        val refreshToken = tokens.refreshToken ?: return@withLock if (forceRefresh) null else tokens.accessToken
        val refreshed = try {
            token(mapOf("grant_type" to "refresh_token", "refresh_token" to refreshToken, "resource" to credential.server.resource), credential, refreshToken)
        } catch (error: RemoteMCPError) {
            if (error.authorization != null) save(endpoint, credential.copy(tokens = null))
            throw error
        }
        save(endpoint, credential.copy(tokens = refreshed))
        OxLog.info("mcpOAuth.refresh.completed", "endpoint" to LogPrivacy.url(endpoint))
        refreshed.accessToken
    }

    fun configuredAccessToken(endpoint: String): String? = load(endpoint)?.tokens?.accessToken

    fun hasCredential(endpoint: String): Boolean = load(endpoint) != null

    fun clear(endpoint: String) = keys.remove(account(endpoint))

    suspend fun authorize(endpoint: String, challenge: RemoteMCPAuthorizationChallenge): String {
        val server = discover(endpoint, challenge)
        var credential = load(endpoint)?.takeIf { it.server.issuer == server.issuer && it.server.resource == server.resource }
        if (credential == null) {
            credential = Credential(server, register(server))
            save(endpoint, credential)
        }
        return authorize(endpoint, credential)
    }

    suspend fun reauthorize(endpoint: String): String =
        authorize(endpoint, load(endpoint) ?: throw RemoteMCPError("Connect to this MCP server again to discover its OAuth settings."))

    suspend fun advertisesAuthorization(endpoint: String): Boolean {
        val metadata = runCatching { protectedResource(endpoint, RemoteMCPAuthorizationChallenge(null)) }.getOrNull() ?: return false
        return metadata.first == endpoint && metadata.second.any { allows(it) }
    }

    private suspend fun authorize(endpoint: String, credential: Credential): String {
        val pkce = OAuthSupport.makePkce()
        val state = UUID.randomUUID().toString()
        val authorizeUrl = credential.server.authorizationEndpoint.toUri().buildUpon().apply {
            appendQueryParameter("response_type", "code")
            appendQueryParameter("client_id", credential.registration.clientID)
            appendQueryParameter("redirect_uri", REDIRECT)
            appendQueryParameter("code_challenge", pkce.challenge)
            appendQueryParameter("code_challenge_method", "S256")
            appendQueryParameter("state", state)
            appendQueryParameter("resource", credential.server.resource)
            credential.server.scope?.let { appendQueryParameter("scope", it) }
        }.build()
        OxLog.info("mcpOAuth.authorize.presenting", "issuer" to LogPrivacy.url(credential.server.issuer))
        val callback = present(authorizeUrl, REDIRECT) ?: throw RemoteMCPError("Login was cancelled.")
        (callback.getQueryParameter("error_description") ?: callback.getQueryParameter("error"))?.let { throw RemoteMCPError(it) }
        val code = callback.getQueryParameter("code")
        if (callback.getQueryParameter("state") != state || code.isNullOrEmpty()) throw RemoteMCPError("The OAuth callback was invalid.")
        val tokens = token(
            mapOf("grant_type" to "authorization_code", "code" to code, "redirect_uri" to REDIRECT, "code_verifier" to pkce.verifier, "resource" to credential.server.resource),
            credential, null,
        )
        save(endpoint, credential.copy(tokens = tokens))
        OxLog.info("mcpOAuth.authorize.completed", "issuer" to LogPrivacy.url(credential.server.issuer))
        return tokens.accessToken
    }

    private suspend fun discover(endpoint: String, challenge: RemoteMCPAuthorizationChallenge): Server {
        val (resource, servers, scopes) = protectedResource(endpoint, challenge)
        val issuerUrl = servers.firstOrNull()
        if (resource != endpoint || issuerUrl == null || !allows(issuerUrl)) throw RemoteMCPError("The MCP server published invalid protected-resource metadata.")
        val metadata = authorizationServer(issuerUrl)
        val issuer = metadata.text("issuer")
        val authorizationEndpoint = metadata.text("authorization_endpoint")
        val tokenEndpoint = metadata.text("token_endpoint")
        val methods = (metadata["code_challenge_methods_supported"] as? JsonArray)?.mapNotNull { (it as? JsonPrimitive)?.contentOrNull }
        if (issuer == null || !sameIssuer(issuer, issuerUrl) || authorizationEndpoint == null || tokenEndpoint == null ||
            !allows(issuer) || !allows(authorizationEndpoint) || !allows(tokenEndpoint) || (methods != null && "S256" !in methods)) {
            throw RemoteMCPError("The authorization server does not support a secure PKCE flow.")
        }
        val registration = metadata.text("registration_endpoint")
        if (registration != null && !allows(registration)) throw RemoteMCPError("The authorization server published an invalid registration endpoint.")
        OxLog.info("mcpOAuth.discovery", "resource" to LogPrivacy.url(endpoint), "issuer" to LogPrivacy.url(issuer))
        return Server(resource, issuer, authorizationEndpoint, tokenEndpoint, registration, challenge.scope ?: scopes?.joinToString(" "))
    }

    private suspend fun protectedResource(endpoint: String, challenge: RemoteMCPAuthorizationChallenge): Triple<String, List<String>, List<String>?> {
        val url = endpoint.toHttpUrlOrNull() ?: throw RemoteMCPError("Enter a public HTTPS MCP endpoint.")
        val path = url.encodedPath.takeIf { it != "/" }.orEmpty()
        val origin = "${url.scheme}://${url.host}${if (url.port != okhttp3.HttpUrl.defaultPort(url.scheme)) ":${url.port}" else ""}"
        val candidates = listOfNotNull(challenge.resourceMetadataUrl?.takeIf(::allows), "$origin/.well-known/oauth-protected-resource$path", "$origin/.well-known/oauth-protected-resource").distinct()
        for (candidate in candidates) {
            val fields = runCatching { get(candidate) }.getOrNull() ?: continue
            val resource = fields.text("resource") ?: continue
            val servers = (fields["authorization_servers"] as? JsonArray)?.mapNotNull { (it as? JsonPrimitive)?.contentOrNull } ?: continue
            return Triple(resource, servers, (fields["scopes_supported"] as? JsonArray)?.mapNotNull { (it as? JsonPrimitive)?.contentOrNull })
        }
        throw RemoteMCPError("The MCP server did not publish protected-resource metadata.")
    }

    private suspend fun authorizationServer(issuer: String): JsonObject {
        val url = issuer.toHttpUrlOrNull() ?: throw RemoteMCPError("The authorization server URL was invalid.")
        val path = url.encodedPath.takeIf { it != "/" }.orEmpty()
        val origin = "${url.scheme}://${url.host}${if (url.port != okhttp3.HttpUrl.defaultPort(url.scheme)) ":${url.port}" else ""}"
        for (candidate in listOf("$origin/.well-known/oauth-authorization-server$path", "$origin/.well-known/openid-configuration$path", "$origin$path/.well-known/openid-configuration").distinct()) {
            val fields = runCatching { get(candidate) }.getOrNull() ?: continue
            if (fields.text("issuer") != null && fields.text("authorization_endpoint") != null) return fields
        }
        throw RemoteMCPError("The authorization server did not publish OAuth metadata.")
    }

    private suspend fun register(server: Server): Registration {
        val endpoint = server.registrationEndpoint ?: throw RemoteMCPError("This server requires a pre-registered OAuth client, which Ox does not have.")
        val body = """{"client_name":"Ox","redirect_uris":["$REDIRECT"],"grant_types":["authorization_code","refresh_token"],"response_types":["code"],"token_endpoint_auth_method":"none"}"""
        val (status, data) = send(Request.Builder().url(endpoint).post(body.toRequestBody(JSON)).build())
        val fields = runCatching { Json.parseToJsonElement(data) as JsonObject }.getOrNull()
        val clientId = fields?.text("client_id")
        if ((status != 200 && status != 201) || clientId.isNullOrEmpty()) throw RemoteMCPError("The authorization server rejected client registration.")
        OxLog.info("mcpOAuth.registration.completed", "issuer" to LogPrivacy.url(server.issuer))
        return Registration(clientId, fields.text("client_secret"), fields.text("token_endpoint_auth_method") ?: "none")
    }

    private suspend fun token(form: Map<String, String>, credential: Credential, previousRefresh: String?): Tokens {
        val values = form.toMutableMap()
        val request = Request.Builder().url(credential.server.tokenEndpoint)
        when (credential.registration.tokenEndpointAuthMethod) {
            "none" -> values["client_id"] = credential.registration.clientID
            "client_secret_post" -> {
                values["client_id"] = credential.registration.clientID
                values["client_secret"] = credential.registration.clientSecret ?: throw RemoteMCPError("The OAuth client secret was missing.")
            }
            "client_secret_basic" -> {
                val secret = credential.registration.clientSecret ?: throw RemoteMCPError("The OAuth client secret was missing.")
                request.header("Authorization", "Basic " + java.util.Base64.getEncoder().encodeToString("${credential.registration.clientID}:$secret".toByteArray()))
            }
            else -> throw RemoteMCPError("The authorization server selected an unsupported client authentication method.")
        }
        val (status, data) = send(request.post(OAuthSupport.formEncoded(values).toRequestBody(FORM)).build())
        if (previousRefresh != null && status in setOf(400, 401)) {
            OxLog.error("mcpOAuth.refresh.rejected", "status" to status)
            throw RemoteMCPError.authorizationRequired(null)
        }
        val fields = runCatching { Json.parseToJsonElement(data) as JsonObject }.getOrNull()
        val access = fields?.text("access_token")
        val type = fields?.text("token_type")
        if (status !in 200..299 || access.isNullOrEmpty() || !type.equals("Bearer", ignoreCase = true)) {
            OxLog.error("mcpOAuth.token.rejected", "status" to status, "refresh" to (previousRefresh != null))
            throw RemoteMCPError("The authorization server rejected the token request.")
        }
        val expires = (fields["expires_in"] as? JsonPrimitive)?.doubleOrNull
        return Tokens(access, fields.text("refresh_token") ?: previousRefresh, type!!, expires?.let { System.currentTimeMillis() + (it * 1000).toLong() }, fields.text("scope"))
    }

    private suspend fun get(url: String): JsonObject? {
        if (!allows(url)) throw RemoteMCPError("OAuth metadata must use a public HTTPS URL.")
        val (status, data) = send(Request.Builder().url(url).header("Accept", "application/json").build())
        return if (status == 200) runCatching { Json.parseToJsonElement(data) as JsonObject }.getOrNull() else null
    }

    private suspend fun send(request: Request): Pair<Int, String> {
        if (!allows(request.url.toString())) throw RemoteMCPError("OAuth endpoints must use public HTTPS URLs.")
        val response = withContext(Dispatchers.IO) {
            suspendCancellableCoroutine<Response> { continuation ->
                val call = client.newCall(request)
                continuation.invokeOnCancellation { call.cancel() }
                call.enqueue(object : Callback {
                    override fun onFailure(call: Call, e: IOException) = continuation.resumeWithException(RemoteMCPError("Could not reach the OAuth server: ${e.message}"))
                    override fun onResponse(call: Call, response: Response) = continuation.resume(response)
                })
            }
        }
        return response.use {
            val source = it.body.source()
            val buffer = okio.Buffer()
            while (source.read(buffer, 64 * 1024) != -1L) if (buffer.size > MAX_BYTES) throw RemoteMCPError("The OAuth response was too large.")
            it.code to buffer.readUtf8()
        }
    }

    private fun load(endpoint: String): Credential? = keys.read(account(endpoint))?.let { runCatching { json.decodeFromString(Credential.serializer(), it) }.getOrNull() }

    private fun save(endpoint: String, credential: Credential) = keys.write(account(endpoint), json.encodeToString(Credential.serializer(), credential))

    private fun account(endpoint: String) = "mcp:" + MessageDigest.getInstance("SHA-256").digest(endpoint.toByteArray()).joinToString("") { "%02x".format(it) }

    private fun sameIssuer(left: String, right: String) = left.trimEnd('/') == right.trimEnd('/')

    /** Public HTTPS, plus loopback HTTP in debug builds as iOS allows in simulator builds. */
    private fun allows(url: String): Boolean = url.toHttpUrlOrNull()?.let {
        (it.isHttps || (ai.openox.ox.BuildConfig.DEBUG && it.host in setOf("127.0.0.1", "localhost"))) && it.username.isEmpty() && it.fragment == null
    } == true

    private fun JsonObject.text(key: String) = (this[key] as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull

    private companion object {
        const val REDIRECT = "http://localhost:49213/oauth/callback"
        const val MAX_BYTES = 1024 * 1024
        val JSON = "application/json".toMediaType()
        val FORM = "application/x-www-form-urlencoded".toMediaType()
    }
}

package ai.openox.ox.runtime.services.api

import ai.openox.ox.diagnostics.OxLog
import ai.openox.ox.runtime.agent.llm.auth.OAuthSupport
import ai.openox.ox.runtime.credentials.ProviderKeys
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.RequestBody.Companion.toRequestBody
import java.security.MessageDigest
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import okhttp3.Request

/** An API service's authentication scheme from its manifest, as iOS APIServiceAuth. */
sealed interface APIServiceAuth {
    data object None : APIServiceAuth
    data class ApiKey(val location: String, val name: String) : APIServiceAuth
    data object Basic : APIServiceAuth
    data object Bearer : APIServiceAuth
    data class OAuth(val authorizationUrl: String, val tokenUrl: String, val clientId: String, val redirectUri: String, val scopes: List<String>) : APIServiceAuth

    val requiresCredentials: Boolean get() = this != None

    companion object {
        fun parse(value: JsonElement?): APIServiceAuth {
            val fields = value as? JsonObject ?: throw APIServiceError("The API service configuration is invalid.")
            fun text(key: String) = (fields[key] as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull
            val (auth, allowed) = when (text("type")) {
                "none" -> None to setOf("type")
                "apiKey" -> {
                    val location = text("in")?.takeIf { it in setOf("header", "query") }
                    val name = text("name")?.takeIf { Regex("^[A-Za-z0-9_-]+$").matches(it) }
                    if (location == null || name == null) throw APIServiceError("The API service configuration is invalid.")
                    ApiKey(location, name) to setOf("type", "in", "name")
                }
                "http" -> when (text("scheme")) {
                    "basic" -> Basic
                    "bearer" -> Bearer
                    else -> throw APIServiceError("The API service configuration is invalid.")
                } to setOf("type", "scheme")
                "oauth2" -> {
                    val scopes = (fields["scopes"] as? JsonArray)?.map { (it as? JsonPrimitive)?.contentOrNull?.takeIf(String::isNotEmpty) ?: throw APIServiceError("The API service configuration is invalid.") }
                    val authorize = text("authorizationURL")
                    val token = text("tokenURL")
                    val client = text("clientID")
                    val redirect = text("redirectURI")
                    if (text("flow") != "authorizationCode" || text("pkce") != "S256" || scopes == null || authorize == null || token == null ||
                        !validEndpoint(authorize) || !validEndpoint(token) || client.isNullOrEmpty() || redirect == null ||
                        redirect.substringBefore(':').lowercase() in setOf("http", "https", redirect.lowercase()) || '?' in redirect || '#' in redirect) {
                        throw APIServiceError("The API service configuration is invalid.")
                    }
                    OAuth(authorize, token, client, redirect, scopes) to setOf("type", "flow", "authorizationURL", "tokenURL", "clientID", "redirectURI", "scopes", "pkce")
                }
                else -> throw APIServiceError("The API service configuration is invalid.")
            }
            if (!allowed.containsAll(fields.keys)) throw APIServiceError("The API service configuration is invalid.")
            return auth
        }

        fun validEndpoint(url: String) = url.toHttpUrlOrNull()?.let { it.isHttps && it.username.isEmpty() && it.query == null && it.fragment == null } == true
    }
}

class APIServiceError(message: String, val authorizationRequired: Boolean = false) : Exception(message)

@Serializable
data class APIServiceCredential(val version: Int = 1, val binding: String, val secret: String, val username: String? = null, val refreshToken: String? = null, val expiresAt: Long? = null, val scopes: List<String>? = null)

/**
 * Credentials for one API service, bound to its auth configuration and base URL so a changed manifest never reuses
 * them, stored encrypted per Profile, as iOS APIServiceAuthorization.
 */
class APIServiceAuthorization(manifest: JsonObject, repositoryId: String, domain: String, private val keys: ProviderKeys) {
    val auth: APIServiceAuth = APIServiceAuth.parse(manifest["auth"])
    val binding: String
    private val account: String
    @Volatile private var rejected: APIServiceCredential? = null

    init {
        val baseUrl = (manifest["baseUrl"] as? JsonPrimitive)?.contentOrNull ?: throw APIServiceError("The API service configuration is invalid.")
        val configuration = JsonObject(sortedMapOf("auth" to manifest["auth"]!!, "baseURL" to JsonPrimitive(baseUrl), "domain" to JsonPrimitive(domain), "repository" to JsonPrimitive(repositoryId)))
        binding = sha256(configuration.toString())
        account = "service:api:" + sha256("$repositoryId:$domain")
    }

    val credential: APIServiceCredential?
        get() = keys.read(account)?.let { runCatching { JSON.decodeFromString(APIServiceCredential.serializer(), it) }.getOrNull() }?.takeIf { it.version == 1 && it.binding == binding }

    val isConfigured: Boolean
        get() {
            if (!auth.requiresCredentials) return true
            val current = credential ?: return false
            if (auth is APIServiceAuth.OAuth && current.expiresAt?.let { it <= System.currentTimeMillis() } == true) return current.refreshToken != null
            return current != rejected
        }

    fun save(credential: APIServiceCredential) {
        keys.write(account, JSON.encodeToString(APIServiceCredential.serializer(), credential))
        rejected = null
    }

    fun clear() {
        keys.remove(account)
        rejected = null
    }

    fun rejectCredential() {
        rejected = credential
    }

    fun prepare(request: Request): Request {
        if (!auth.requiresCredentials) return request
        val current = credential?.takeIf { it != rejected } ?: throw APIServiceError("Set up authentication for this service before invoking it.", authorizationRequired = true)
        return when (auth) {
            APIServiceAuth.None -> request
            is APIServiceAuth.ApiKey -> if (auth.location == "header") request.newBuilder().header(auth.name, current.secret).build()
            else request.newBuilder().url(request.url.newBuilder().removeAllQueryParameters(auth.name).addQueryParameter(auth.name, current.secret).build()).build()
            APIServiceAuth.Basic -> request.newBuilder().header("Authorization", "Basic " + java.util.Base64.getEncoder().encodeToString("${current.username.orEmpty()}:${current.secret}".toByteArray())).build()
            APIServiceAuth.Bearer, is APIServiceAuth.OAuth -> request.newBuilder().header("Authorization", "Bearer ${current.secret}").build()
        }
    }

    suspend fun refreshIfExpired(http: OkHttpClient) {
        val configuration = auth as? APIServiceAuth.OAuth ?: return
        val current = credential?.takeIf { stored -> stored.expiresAt?.let { it <= System.currentTimeMillis() + REFRESH_MARGIN_MS } == true } ?: return
        val token = current.refreshToken ?: throw APIServiceError("Set up authentication for this service before invoking it.", authorizationRequired = true)
        val refreshed = try {
            exchange(http, configuration, mapOf("grant_type" to "refresh_token", "refresh_token" to token), current)
        } catch (error: APIServiceError) {
            if (error.authorizationRequired) clear()
            throw error
        }
        save(refreshed)
        OxLog.info("APIServiceAuthorization.refreshed", "binding" to binding.take(8))
    }

    suspend fun exchange(http: OkHttpClient, configuration: APIServiceAuth.OAuth, form: Map<String, String>, previous: APIServiceCredential? = null): APIServiceCredential {
        val request = Request.Builder().url(configuration.tokenUrl)
            .post(OAuthSupport.formEncoded(form + ("client_id" to configuration.clientId)).toRequestBody("application/x-www-form-urlencoded".toMediaType()))
            .build()
        val (status, text) = withContext(Dispatchers.IO) {
            http.newCall(request).execute().use { response -> response.code to response.peekBody(MAX_TOKEN_BYTES).string() }
        }
        val raw = runCatching { Json.parseToJsonElement(text) as? JsonObject }.getOrNull()
        if (status == 400 && (raw?.get("error") as? JsonPrimitive)?.contentOrNull == "invalid_grant") throw APIServiceError("Set up authentication for this service before invoking it.", authorizationRequired = true)
        fun text(key: String) = (raw?.get(key) as? JsonPrimitive)?.contentOrNull
        val token = text("access_token")?.takeIf { it.isNotEmpty() }
        if (status !in 200..299 || token == null || text("token_type")?.lowercase() != "bearer") throw APIServiceError("Authorization failed.")
        val scopes = text("scope")?.split(' ')?.filter { it.isNotEmpty() } ?: previous?.scopes ?: configuration.scopes
        if (!scopes.containsAll(configuration.scopes)) throw APIServiceError("Authorization failed.")
        val lifetime = text("expires_in")?.toDoubleOrNull() ?: DEFAULT_LIFETIME_SECONDS
        return APIServiceCredential(
            binding = binding, secret = token, refreshToken = text("refresh_token") ?: previous?.refreshToken,
            expiresAt = System.currentTimeMillis() + (lifetime * 1000).toLong(), scopes = scopes,
        )
    }

    private companion object {
        const val MAX_TOKEN_BYTES = 64_000L
        const val DEFAULT_LIFETIME_SECONDS = 3600.0
        const val REFRESH_MARGIN_MS = 30_000L
        val JSON = Json { ignoreUnknownKeys = true; explicitNulls = false }
        fun sha256(text: String) = MessageDigest.getInstance("SHA-256").digest(text.toByteArray()).joinToString("") { "%02x".format(it) }
    }
}

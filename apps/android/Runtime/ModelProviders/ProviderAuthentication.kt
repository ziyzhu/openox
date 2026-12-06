package ai.openox.ox.runtime.modelproviders

import ai.openox.ox.diagnostics.OxLog
import ai.openox.ox.runtime.agent.llm.auth.OAuthSupport
import ai.openox.ox.runtime.credentials.ProviderKeys
import android.net.Uri
import androidx.core.net.toUri
import java.io.IOException
import java.util.UUID
import java.util.concurrent.TimeUnit
import kotlin.coroutines.resume
import kotlin.coroutines.resumeWithException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.doubleOrNull
import okhttp3.Call
import okhttp3.Callback
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.Response

/**
 * A model provider's OAuth account (authorization code with PKCE, or device code), with token refresh, as iOS
 * ProviderOAuthAccount. Tokens are Keystore-encrypted under the provider's credential key.
 */
class ProviderOAuthAccount(private val definition: ProviderDefinition, private val keys: ProviderKeys, http: OkHttpClient) {
    @Serializable
    data class Tokens(val accessToken: String, val refreshToken: String? = null, val idToken: String? = null, val expiresAt: Long? = null)

    /** Presents the browser for authorization codes, or the verification page and user code for device codes. */
    interface Presenter {
        suspend fun oauth(authorize: Uri, redirect: String): Uri?
        suspend fun device(verification: Uri, userCode: String, poll: suspend () -> Boolean): Boolean
    }

    private val client = http.newBuilder().callTimeout(30, TimeUnit.SECONDS).build()
    private val refreshing = Mutex()
    private val key = "oauth:${definition.id}"
    private val json = Json { ignoreUnknownKeys = true; explicitNulls = false }

    val isSignedIn: Boolean get() = current() != null

    private fun current(): Tokens? = keys.read(key)?.let { runCatching { json.decodeFromString(Tokens.serializer(), it) }.getOrNull() }

    private fun store(tokens: Tokens?) = if (tokens == null) keys.remove(key) else keys.write(key, json.encodeToString(Tokens.serializer(), tokens))

    fun signOut() = store(null)

    suspend fun accessToken(forceRefresh: Boolean = false): String = refreshing.withLock {
        val tokens = current() ?: throw IllegalStateException("Not authenticated with ${definition.name}")
        val expiring = tokens.expiresAt?.let { it <= System.currentTimeMillis() + 60_000 } ?: false
        if (!forceRefresh && !expiring) return@withLock tokens.accessToken
        val refresh = tokens.refreshToken?.takeIf { it.isNotEmpty() } ?: run {
            if (expiring || forceRefresh) throw IllegalStateException("Authentication expired; reconnect to ${definition.name}")
            return@withLock tokens.accessToken
        }
        val response = post(definition.auth.tokenURL!!, mapOf("grant_type" to "refresh_token", "refresh_token" to refresh, "client_id" to definition.auth.clientID!!))
        val refreshed = decode(response, tokens)
        store(refreshed)
        refreshed.accessToken
    }

    suspend fun login(presenter: Presenter): Boolean = when (definition.auth.flow) {
        "authorization-code" -> authorize(presenter)?.let { store(it); true } ?: false
        "device-code" -> {
            val grant = deviceGrant()
            presenter.device(grant.verification.toUri(), grant.userCode) { poll(grant) } && isSignedIn
        }
        else -> throw IllegalStateException("Missing OAuth flow")
    }

    private suspend fun authorize(presenter: Presenter): Tokens? {
        val auth = definition.auth
        val pkce = OAuthSupport.makePkce()
        val state = UUID.randomUUID().toString()
        val parameters = (auth.authorizeParams.orEmpty() + mapOf(
            "response_type" to "code", "client_id" to auth.clientID!!, "redirect_uri" to auth.redirectURI!!,
            "scope" to auth.scopes.orEmpty().joinToString(" "), "state" to state, "code_challenge" to pkce.challenge, "code_challenge_method" to "S256",
        )).toSortedMap()
        val url = auth.authorizeURL!!.toUri().buildUpon().apply { parameters.forEach { (name, value) -> appendQueryParameter(name, value) } }.build()
        val callback = presenter.oauth(url, auth.redirectURI) ?: return null
        val expected = auth.redirectURI.toUri()
        val code = callback.getQueryParameter("code")
        if (callback.scheme != expected.scheme || callback.host != expected.host || callback.port != expected.port || callback.path != expected.path ||
            callback.getQueryParameter("state") != state || code.isNullOrEmpty()) {
            throw IllegalStateException("OAuth returned an invalid callback")
        }
        val fields = mutableMapOf(
            "grant_type" to "authorization_code", "code" to code, "client_id" to auth.clientID,
            "redirect_uri" to auth.redirectURI, "code_verifier" to pkce.verifier,
        )
        if (definition.id == "claude-subscription") fields["state"] = state
        return decode(post(auth.tokenURL!!, fields), null)
    }

    private class DeviceGrant(val deviceCode: String, val userCode: String, val verification: String, var interval: Long, val expiresAt: Long)

    private suspend fun deviceGrant(): DeviceGrant {
        val fields = mutableMapOf("client_id" to definition.auth.clientID!!)
        definition.auth.scopes?.takeIf { it.isNotEmpty() }?.let { fields["scope"] = it.joinToString(" ") }
        val response = post(definition.auth.deviceAuthorizationURL!!, fields)
        val code = response.text("device_code")
        val user = response.text("user_code")
        val uri = response.text("verification_uri_complete") ?: response.text("verification_uri")
        val expires = (response["expires_in"] as? JsonPrimitive)?.doubleOrNull
        if (code.isNullOrEmpty() || user.isNullOrEmpty() || uri == null || !uri.startsWith("https://") || expires == null || expires <= 0) {
            throw IllegalStateException("OAuth returned an invalid device authorization")
        }
        val interval = maxOf((response["interval"] as? JsonPrimitive)?.doubleOrNull ?: 5.0, 1.0)
        return DeviceGrant(code, user, uri, (interval * 1000).toLong(), System.currentTimeMillis() + (expires * 1000).toLong())
    }

    private suspend fun poll(grant: DeviceGrant): Boolean {
        while (System.currentTimeMillis() < grant.expiresAt) {
            delay(grant.interval)
            // The user is in the browser, and Android blocks background network access; retry until Ox returns.
            val response = try {
                post(definition.auth.tokenURL!!, mapOf(
                    "client_id" to definition.auth.clientID!!, "device_code" to grant.deviceCode, "grant_type" to "urn:ietf:params:oauth:grant-type:device_code",
                ), allowOAuthError = true)
            } catch (_: IOException) {
                continue
            }
            when (response.text("error")) {
                "authorization_pending" -> continue
                "slow_down" -> grant.interval += 5_000
                "access_denied", "expired_token" -> throw IllegalStateException("OAuth device authorization ended without authorization")
                null -> {
                    store(decode(response, null))
                    return true
                }
                else -> throw IllegalStateException("OAuth device authorization failed")
            }
        }
        throw IllegalStateException("OAuth device authorization expired")
    }

    private suspend fun post(url: String, fields: Map<String, String>, allowOAuthError: Boolean = false): JsonObject {
        val body = if (definition.auth.requestEncoding == "json") JsonObject(fields.mapValues { JsonPrimitive(it.value) }).toString().toRequestBody(JSON)
        else OAuthSupport.formEncoded(fields).toRequestBody(FORM)
        val request = Request.Builder().url(url).header("Accept", "application/json").post(body).build()
        val response = withContext(Dispatchers.IO) {
            suspendCancellableCoroutine<Response> { continuation ->
                val call = client.newCall(request)
                continuation.invokeOnCancellation { call.cancel() }
                call.enqueue(object : Callback {
                    override fun onFailure(call: Call, e: IOException) = continuation.resumeWithException(e)
                    override fun onResponse(call: Call, response: Response) = continuation.resume(response)
                })
            }
        }
        val (status, text) = response.use { it.code to it.body.string() }
        val fields = runCatching { Json.parseToJsonElement(text) as JsonObject }.getOrNull()
        OxLog.info("providerOAuth.exchange", "provider" to definition.id, "status" to status, "error" to (fields?.text("error") ?: "none").take(40))
        if (fields == null || !(status in 200..299 || (allowOAuthError && status == 400 && fields["error"] != null))) throw IllegalStateException("OAuth endpoint returned HTTP $status")
        return fields
    }

    private fun decode(response: JsonObject, previous: Tokens?): Tokens {
        val access = response.text("access_token")
        if (access.isNullOrEmpty() || !(response.text("token_type") ?: "bearer").equals("bearer", true)) throw IllegalStateException("OAuth returned an invalid bearer-token response")
        val expires = (response["expires_in"] as? JsonPrimitive)?.doubleOrNull
        if (expires != null && expires <= 0) throw IllegalStateException("OAuth returned an invalid token expiry")
        return Tokens(access, response.text("refresh_token") ?: previous?.refreshToken, response.text("id_token") ?: previous?.idToken, expires?.let { System.currentTimeMillis() + (it * 1000).toLong() })
    }

    private fun JsonObject.text(key: String) = (this[key] as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull

    private companion object {
        val JSON = "application/json".toMediaType()
        val FORM = "application/x-www-form-urlencoded".toMediaType()
    }
}

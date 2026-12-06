package ai.openox.ox.runtime.agent.llm.providers.xai

import ai.openox.ox.diagnostics.OxLog
import ai.openox.ox.runtime.agent.llm.auth.OAuthSupport
import android.net.Uri
import androidx.core.net.toUri
import java.io.IOException
import java.util.Base64
import kotlin.coroutines.resume
import kotlin.coroutines.resumeWithException
import kotlinx.coroutines.suspendCancellableCoroutine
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

@Serializable
data class XAITokens(val accessToken: String, val refreshToken: String, val idToken: String, val expiresAt: Long)

class XAIError(message: String) : IllegalStateException(message)

/** xAI (SuperGrok) OAuth with PKCE and refresh, as iOS XAIOAuth. */
object XAIOAuth {
    const val CLIENT_ID = "b1a00492-073a-47ea-816f-4c329264a828"
    const val REDIRECT_URI = "http://127.0.0.1:56121/callback"
    const val RESPONSES_BASE_URL = "https://api.x.ai/v1"

    private const val AUTHORIZE_ENDPOINT = "https://auth.x.ai/oauth2/authorize"
    private const val TOKEN_ENDPOINT = "https://auth.x.ai/oauth2/token"
    private const val SCOPE = "openid profile email offline_access grok-cli:access api:access"

    fun authorizeURL(pkce: OAuthSupport.Pkce, state: String, nonce: String): Uri = AUTHORIZE_ENDPOINT.toUri().buildUpon()
        .appendQueryParameter("response_type", "code")
        .appendQueryParameter("client_id", CLIENT_ID)
        .appendQueryParameter("redirect_uri", REDIRECT_URI)
        .appendQueryParameter("scope", SCOPE)
        .appendQueryParameter("code_challenge", pkce.challenge)
        .appendQueryParameter("code_challenge_method", "S256")
        .appendQueryParameter("state", state)
        .appendQueryParameter("nonce", nonce)
        .appendQueryParameter("plan", "generic")
        .appendQueryParameter("referrer", "ox")
        .build()

    suspend fun exchangeCode(http: OkHttpClient, code: String, verifier: String): XAITokens = postToken(http, mapOf(
        "grant_type" to "authorization_code", "code" to code, "redirect_uri" to REDIRECT_URI, "client_id" to CLIENT_ID, "code_verifier" to verifier,
    ))

    suspend fun refresh(http: OkHttpClient, tokens: XAITokens): XAITokens = postToken(http, mapOf(
        "grant_type" to "refresh_token", "refresh_token" to tokens.refreshToken, "client_id" to CLIENT_ID,
    ), tokens.refreshToken, tokens.idToken)

    fun email(tokens: XAITokens): String? = runCatching {
        val payload = String(Base64.getUrlDecoder().decode(tokens.idToken.split('.')[1]))
        ((Json.parseToJsonElement(payload) as JsonObject)["email"] as JsonPrimitive).contentOrNull
    }.getOrNull()

    private suspend fun postToken(http: OkHttpClient, form: Map<String, String>, fallbackRefresh: String = "", fallbackIdToken: String = ""): XAITokens {
        val request = Request.Builder().url(TOKEN_ENDPOINT)
            .header("Accept", "application/json")
            .header("User-Agent", "Ox/Android")
            .post(OAuthSupport.formEncoded(form).toRequestBody("application/x-www-form-urlencoded".toMediaType()))
            .build()
        val response = suspendCancellableCoroutine<Response> { continuation ->
            val call = http.newCall(request)
            continuation.invokeOnCancellation { call.cancel() }
            call.enqueue(object : Callback {
                override fun onFailure(call: Call, e: IOException) = continuation.resumeWithException(e)
                override fun onResponse(call: Call, response: Response) = continuation.resume(response)
            })
        }
        val (status, text) = response.use { it.code to it.body.string() }
        if (status !in 200..299) {
            OxLog.error("xaiOAuth.token.failed", "status" to status, "grant" to form["grant_type"])
            throw XAIError("xAI authorization HTTP $status")
        }
        val fields = runCatching { Json.parseToJsonElement(text) as JsonObject }.getOrNull()
        fun text(key: String) = (fields?.get(key) as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull
        val access = text("access_token")
        if (access.isNullOrEmpty()) throw XAIError("xAI returned malformed authorization data")
        val expires = (fields?.get("expires_in") as? JsonPrimitive)?.doubleOrNull ?: 3600.0
        return XAITokens(access, text("refresh_token") ?: fallbackRefresh, text("id_token") ?: fallbackIdToken, System.currentTimeMillis() + (expires * 1000).toLong())
    }
}

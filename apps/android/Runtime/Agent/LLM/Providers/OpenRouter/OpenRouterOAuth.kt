package ai.openox.ox.runtime.agent.llm.providers.openrouter

import ai.openox.ox.diagnostics.OxLog
import ai.openox.ox.runtime.agent.llm.auth.OAuthSupport
import android.net.Uri
import androidx.core.net.toUri
import java.io.IOException
import kotlin.coroutines.resume
import kotlin.coroutines.resumeWithException
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.put
import kotlinx.serialization.json.buildJsonObject
import okhttp3.Call
import okhttp3.Callback
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.Response

@Serializable
data class OpenRouterCredential(val apiKey: String)

class OpenRouterError(message: String) : IllegalStateException(message)

/** OpenRouter's PKCE key exchange, as iOS OpenRouterOAuth. */
object OpenRouterOAuth {
    const val REDIRECT_URI = "http://localhost:14101/callback"
    const val API_BASE_URL = "https://openrouter.ai/api/v1"

    private const val AUTHORIZE_ENDPOINT = "https://openrouter.ai/auth"
    private const val KEY_ENDPOINT = "https://openrouter.ai/api/v1/auth/keys"

    fun authorizeURL(pkce: OAuthSupport.Pkce): Uri = AUTHORIZE_ENDPOINT.toUri().buildUpon()
        .appendQueryParameter("callback_url", REDIRECT_URI)
        .appendQueryParameter("code_challenge", pkce.challenge)
        .appendQueryParameter("code_challenge_method", "S256")
        .build()

    suspend fun exchangeCode(http: OkHttpClient, code: String, verifier: String): OpenRouterCredential {
        val body = buildJsonObject {
            put("code", code)
            put("code_verifier", verifier)
            put("code_challenge_method", "S256")
        }
        val request = Request.Builder().url(KEY_ENDPOINT)
            .header("Accept", "application/json")
            .header("User-Agent", "Ox/Android")
            .post(body.toString().toRequestBody("application/json".toMediaType()))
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
            OxLog.error("openRouterOAuth.exchange.failed", "status" to status)
            throw OpenRouterError("OpenRouter authorization HTTP $status")
        }
        val key = runCatching { ((Json.parseToJsonElement(text) as JsonObject)["key"] as JsonPrimitive).contentOrNull }.getOrNull()
        if (key.isNullOrEmpty()) throw OpenRouterError("OpenRouter returned malformed authorization data")
        return OpenRouterCredential(key)
    }
}

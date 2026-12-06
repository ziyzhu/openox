package ai.openox.ox.runtime.agent.llm.providers.openrouter

import ai.openox.ox.diagnostics.OxLog
import ai.openox.ox.runtime.agent.llm.auth.OAuthSupport
import ai.openox.ox.runtime.credentials.ProviderKeys
import android.net.Uri
import kotlinx.serialization.json.Json
import okhttp3.OkHttpClient

/** OpenRouter sign-in that provisions an API key through OAuth PKCE, as iOS OpenRouterSubscriptionAccount. */
class OpenRouterSubscriptionAccount(private val keys: ProviderKeys, private val http: OkHttpClient) {
    val isSignedIn: Boolean get() = current() != null

    private fun current(): OpenRouterCredential? = keys.read(KEY)?.let { runCatching { Json.decodeFromString(OpenRouterCredential.serializer(), it) }.getOrNull() }

    fun apiKey(): String = current()?.apiKey ?: throw OpenRouterError("Not logged in to OpenRouter")

    suspend fun login(present: suspend (authorize: Uri, redirect: String) -> Uri?): Boolean {
        val pkce = OAuthSupport.makePkce()
        val callback = present(OpenRouterOAuth.authorizeURL(pkce), OpenRouterOAuth.REDIRECT_URI) ?: run {
            OxLog.info("openRouterAccount.login.cancelled")
            return false
        }
        (OAuthSupport.queryValue("error_description", callback) ?: OAuthSupport.queryValue("error", callback))?.let { message ->
            OxLog.error("openRouterAccount.login.rejected", "message" to message.take(2_048))
            throw OpenRouterError(message)
        }
        val code = OAuthSupport.queryValue("code", callback)?.takeIf { it.isNotEmpty() } ?: run {
            OxLog.error("openRouterAccount.login.missingCode")
            throw OpenRouterError("OpenRouter returned an invalid login response")
        }
        val credential = OpenRouterOAuth.exchangeCode(http, code, pkce.verifier)
        keys.write(KEY, Json.encodeToString(OpenRouterCredential.serializer(), credential))
        OxLog.info("openRouterAccount.login.success")
        return true
    }

    fun signOut() {
        keys.remove(KEY)
        OxLog.info("openRouterAccount.signOut")
    }

    companion object {
        const val PROVIDER_ID = "openrouter"
        private const val KEY = "oauth:openrouter"
    }
}

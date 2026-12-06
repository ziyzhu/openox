package ai.openox.ox.runtime.agent.llm.providers.xai

import ai.openox.ox.diagnostics.OxLog
import ai.openox.ox.runtime.agent.llm.auth.OAuthSupport
import ai.openox.ox.runtime.credentials.ProviderKeys
import android.net.Uri
import java.util.UUID
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.serialization.json.Json
import okhttp3.OkHttpClient

/** xAI SuperGrok sign-in with token refresh, as iOS XAISubscriptionAccount. */
class XAISubscriptionAccount(private val keys: ProviderKeys, private val http: OkHttpClient) {
    private val refreshing = Mutex()

    val isSignedIn: Boolean get() = current() != null
    val accountLabel: String? get() = current()?.let(XAIOAuth::email)

    private fun current(): XAITokens? = keys.read(KEY)?.let { runCatching { Json.decodeFromString(XAITokens.serializer(), it) }.getOrNull() }

    private fun persist(tokens: XAITokens) = keys.write(KEY, Json.encodeToString(XAITokens.serializer(), tokens))

    suspend fun validToken(forceRefresh: Boolean = false): String = refreshing.withLock {
        val tokens = current() ?: throw XAIError("Not logged in to xAI")
        if (!(forceRefresh || tokens.expiresAt <= System.currentTimeMillis() + REFRESH_SKEW_MS) || tokens.refreshToken.isEmpty()) return@withLock tokens.accessToken
        OxLog.info("xaiAccount.validToken.refreshing", "force" to forceRefresh)
        try {
            XAIOAuth.refresh(http, tokens).also(::persist).accessToken
        } catch (error: CancellationException) {
            throw error
        } catch (error: Exception) {
            OxLog.error("xaiAccount.validToken.refreshFailed", "message" to error.message?.take(2_048))
            if (forceRefresh) throw error
            current()?.accessToken ?: throw XAIError("Not logged in to xAI")
        }
    }

    suspend fun login(present: suspend (authorize: Uri, redirect: String) -> Uri?): Boolean {
        val pkce = OAuthSupport.makePkce()
        val state = UUID.randomUUID().toString()
        val callback = present(XAIOAuth.authorizeURL(pkce, state, UUID.randomUUID().toString()), XAIOAuth.REDIRECT_URI) ?: run {
            OxLog.info("xaiAccount.login.cancelled")
            return false
        }
        val code = OAuthSupport.queryValue("code", callback)
        val returnedState = OAuthSupport.queryValue("state", callback)
        if (code == null || returnedState != state) {
            val message = OAuthSupport.queryValue("error_description", callback) ?: OAuthSupport.queryValue("error", callback) ?: "xAI returned an invalid login response"
            OxLog.error("xaiAccount.login.invalidCallback", "stateMatch" to (returnedState == state), "hasCode" to (code != null), "message" to message.take(2_048))
            throw XAIError(message)
        }
        persist(XAIOAuth.exchangeCode(http, code, pkce.verifier))
        OxLog.info("xaiAccount.login.success")
        return true
    }

    fun signOut() {
        keys.remove(KEY)
        OxLog.info("xaiAccount.signOut")
    }

    companion object {
        const val PROVIDER_ID = "xai"
        private const val KEY = "oauth:xai"
        private const val REFRESH_SKEW_MS = 2 * 60 * 1000L
    }
}

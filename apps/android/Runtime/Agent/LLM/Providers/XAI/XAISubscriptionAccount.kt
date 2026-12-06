package ai.openox.ox.runtime.agent.llm.providers.xai

import ai.openox.ox.diagnostics.OxLog
import ai.openox.ox.runtime.agent.llm.auth.OAuthSupport
import ai.openox.ox.runtime.agent.llm.auth.SubscriptionAccount
import ai.openox.ox.runtime.agent.llm.auth.SubscriptionTokenStore
import ai.openox.ox.runtime.credentials.ProviderKeys
import android.net.Uri
import java.util.UUID
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import okhttp3.OkHttpClient

/** xAI SuperGrok sign-in with token refresh, as iOS XAISubscriptionAccount. */
class XAISubscriptionAccount(keys: ProviderKeys, private val http: OkHttpClient) : SubscriptionAccount {
    private val store = SubscriptionTokenStore(keys, KEY, XAITokens.serializer())
    override val providerName = "xAI"
    override val planLabel: String? get() = if (isSignedIn) "SuperGrok" else null
    private val refreshing = Mutex()

    override val isSignedIn: Boolean get() = current() != null
    override val accountLabel: String? get() = current()?.let(XAIOAuth::email)

    private fun current(): XAITokens? = store.current()

    private fun persist(tokens: XAITokens?) = store.persist(tokens)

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
        store.persist(null)
        OxLog.info("xaiAccount.signOut")
    }

    companion object {
        const val PROVIDER_ID = "xai"
        private const val KEY = "oauth:xai"
        private const val REFRESH_SKEW_MS = 2 * 60 * 1000L
    }
}

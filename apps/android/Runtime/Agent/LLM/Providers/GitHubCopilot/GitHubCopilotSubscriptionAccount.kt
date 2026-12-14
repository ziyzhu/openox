package ai.openox.ox.runtime.agent.llm.providers.githubcopilot

import ai.openox.ox.diagnostics.OxLog
import ai.openox.ox.runtime.agent.llm.auth.SubscriptionAccount
import ai.openox.ox.runtime.agent.llm.auth.SubscriptionTokenStore
import ai.openox.ox.runtime.credentials.ProviderKeys
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import okhttp3.OkHttpClient

/** The GitHub Copilot subscription sign-in and the models it unlocks, as iOS GitHubCopilotSubscriptionAccount. */
class GitHubCopilotSubscriptionAccount(keys: ProviderKeys, private val http: OkHttpClient) : SubscriptionAccount {
    private val store = SubscriptionTokenStore(keys, KEY, GitHubCopilotTokens.serializer())
    override val providerName = "GitHub Copilot"
    override val planLabel: String? get() = if (isSignedIn) "Subscription" else null
    private val refreshing = Mutex()

    override val isSignedIn: Boolean get() = current() != null
    override val accountLabel: String? get() = current()?.accountLabel
    val cachedAvailableModelIDs: Set<String>? get() = current()?.availableModelIDs?.toSet()

    private fun current(): GitHubCopilotTokens? = store.current()

    private fun persist(tokens: GitHubCopilotTokens?) = store.persist(tokens)

    fun accessToken(): String = current()?.accessToken?.takeIf { it.isNotEmpty() } ?: throw GitHubCopilotError("Not logged in to GitHub Copilot")

    suspend fun availableModelIDs(): Set<String> = refreshing.withLock {
        val tokens = current() ?: throw GitHubCopilotError("Not logged in to GitHub Copilot")
        tokens.availableModelIDs?.takeIf { it.isNotEmpty() }?.let { return@withLock it.toSet() }
        val ids = GitHubCopilotOAuth.availableModelIDs(http, tokens.accessToken)
        if (current()?.accessToken == tokens.accessToken) persist(tokens.copy(availableModelIDs = ids))
        ids.toSet()
    }

    /** Runs the device flow; [present] shows the code and verification page while polling. */
    suspend fun login(present: suspend (verification: String, userCode: String, poll: suspend () -> Boolean) -> Boolean): Boolean {
        val grant = GitHubCopilotOAuth.requestDeviceGrant(http)
        val accepted = present(grant.verificationURL, grant.userCode) {
            persist(GitHubCopilotOAuth.poll(http, grant))
            true
        }
        OxLog.info("githubCopilot.login", "outcome" to if (accepted) "success" else "cancelled")
        return accepted && isSignedIn
    }

    fun signOut() {
        persist(null)
        OxLog.info("githubCopilot.signOut")
    }

    companion object {
        const val PROVIDER_ID = "github-copilot"
        private const val KEY = "oauth:github-copilot"
    }
}

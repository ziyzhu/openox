package ai.openox.ox.runtime.agent.llm.auth

import android.net.Uri

/** Opens a browser for an authorization URL and returns the loopback callback, or null when cancelled. */
typealias OAuthAuthorizationPresenter = suspend (authorize: Uri, redirect: String) -> Uri?

/** Shows a device code and verification page while polling; true when the poll authorizes. */
typealias DeviceAuthorizationPresenter = suspend (verification: Uri, userCode: String, poll: suspend () -> Boolean) -> Boolean

class SubscriptionAuthorizationPresenter(val oauth: OAuthAuthorizationPresenter, val device: DeviceAuthorizationPresenter)

/** A model provider account signed in with a subscription rather than an API key, as iOS SubscriptionAccount. */
interface SubscriptionAccount {
    val providerName: String
    val isSignedIn: Boolean
    val planLabel: String? get() = null
    val accountLabel: String? get() = null
    val policyNotice: String? get() = null
}

package ai.openox.ox.runtime.services

import ai.openox.ox.diagnostics.OxLog
import ai.openox.ox.platform.models.L10n
import ai.openox.ox.runtime.LocalHost
import ai.openox.ox.runtime.LocalHost.Companion.CANCELLED
import ai.openox.ox.runtime.agent.llm.auth.OAuthSupport
import ai.openox.ox.runtime.conversations.UserInputField
import ai.openox.ox.runtime.conversations.UserInputForm
import ai.openox.ox.runtime.conversations.ask
import ai.openox.ox.runtime.services.api.APIService
import ai.openox.ox.runtime.services.api.APIServiceAuth
import ai.openox.ox.runtime.services.api.APIServiceAuthorization
import ai.openox.ox.runtime.services.api.APIServiceCredential
import ai.openox.ox.runtime.services.api.APIServiceError
import androidx.core.net.toUri
import java.util.UUID

internal suspend fun LocalHost.presentAPIServiceLogin(conversation: Int, service: APIService, title: String): Boolean {
    val authorization = service.authorization
    val credential = when (val auth = authorization.auth) {
        APIServiceAuth.None -> return true
        is APIServiceAuth.OAuth -> authorizeAPIService(authorization, auth)
        else -> enterAPIServiceCredentials(conversation, title, authorization)
    } ?: return false
    authorization.save(credential)
    OxLog.info("APIServiceLogin.saved", "domain" to service.domain, "kind" to authorization.auth::class.simpleName)
    return true
}

private suspend fun LocalHost.authorizeAPIService(authorization: APIServiceAuthorization, configuration: APIServiceAuth.OAuth): APIServiceCredential? {
    val pkce = OAuthSupport.makePkce()
    val state = UUID.randomUUID().toString()
    val url = configuration.authorizationUrl.toUri().buildUpon()
        .appendQueryParameter("client_id", configuration.clientId)
        .appendQueryParameter("redirect_uri", configuration.redirectUri)
        .appendQueryParameter("response_type", "code")
        .appendQueryParameter("scope", configuration.scopes.joinToString(" "))
        .appendQueryParameter("state", state)
        .appendQueryParameter("code_challenge", pkce.challenge)
        .appendQueryParameter("code_challenge_method", "S256")
        .build()
    val callback = OAuthWebLogin.present(application, url, configuration.redirectUri) ?: return null
    val code = OAuthSupport.queryValue("code", callback)?.takeIf { it.isNotEmpty() }
    val received = callback.buildUpon().clearQuery().fragment(null).build().toString()
    if (OAuthSupport.queryValue("state", callback) != state || code == null || received != configuration.redirectUri) throw APIServiceError("Authorization failed.")
    return authorization.exchange(
        providers.http, configuration,
        mapOf("grant_type" to "authorization_code", "code" to code, "redirect_uri" to configuration.redirectUri, "code_verifier" to pkce.verifier),
    )
}

private suspend fun LocalHost.enterAPIServiceCredentials(conversation: Int, title: String, authorization: APIServiceAuthorization): APIServiceCredential? {
    val basic = authorization.auth == APIServiceAuth.Basic
    val label = L10n.string(
        when (authorization.auth) {
            APIServiceAuth.Basic -> "Password"
            is APIServiceAuth.ApiKey -> "API key"
            else -> "Token"
        },
    )
    val fields = buildList {
        if (basic) add(UserInputField("username", L10n.string("Username"), null, UserInputField.Storage.Credential))
        add(UserInputField("secret", label, null, UserInputField.Storage.Credential))
    }
    val form = UserInputForm(title, fields, null)
    val answer = ask(conversation, form.body, listOf(CANCELLED), allowsCustomAnswer = false, form = form)?.takeIf { it != CANCELLED } ?: return null
    val values = form.values(answer) ?: return null
    if (basic && values["username"].orEmpty().contains(':')) throw APIServiceError("The API request is invalid.")
    return APIServiceCredential(binding = authorization.binding, secret = values.getValue("secret"), username = if (basic) values["username"] else null)
}

package ai.openox.ox.runtime.agent.llm.providers.chatgpt

import android.net.Uri
import androidx.core.net.toUri
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.doubleOrNull
import ai.openox.ox.runtime.services.string

class ChatGptFailure(message: String, val expired: Boolean = false) : Exception(message)

@Serializable
data class ChatGptTokens(
    val accessToken: String,
    val refreshToken: String,
    val idToken: String,
    val clientId: String,
    val subject: String,
    val email: String? = null,
    val scopes: Set<String> = emptySet(),
    val expiresAtMs: Long = 0,
) {
    val usable: Boolean get() = accessToken.isNotEmpty() && "chatgpt.tokens.use.direct" in scopes && "resource.invoke" in scopes
}

/** Sign in with ChatGPT URLs, token decoding and endpoints, as iOS ChatGPTOAuth. */
object ChatGPTOAuth {
    const val RESPONSES_URL = "https://api.openai.com/v1/responses"

    fun authorizeURL(challenge: String, state: String, nonce: String, hostId: String, registration: ChatGptTokens?): Uri {
        val parameters = sortedMapOf(
            "client_id" to (registration?.clientId ?: ChatGptAccount.DYNAMIC_CLIENT), "ext_agent_host_id" to hostId, "response_type" to "code", "redirect_uri" to ChatGptAccount.REDIRECT,
            "scope" to ChatGptAccount.SCOPE, "resource" to ChatGptAccount.RESOURCE, "state" to state, "nonce" to nonce, "code_challenge_method" to "S256", "code_challenge" to challenge,
        )
        if (registration != null) {
            if (registration.idToken.isNotEmpty()) parameters["id_token_hint"] = registration.idToken
            registration.email?.let { parameters["login_hint"] = it }
            if (registration.accessToken.isNotEmpty() && !registration.usable) parameters["prompt"] = "consent"
        } else {
            parameters["agent_name_hint"] = "OpenOx"
        }
        return ChatGptAccount.AUTHORIZE.toUri().buildUpon().apply { parameters.forEach { (name, value) -> appendQueryParameter(name, value) } }.build()
    }


    fun tokens(response: JsonObject, clientId: String, subject: String, email: String?, previous: ChatGptTokens?): ChatGptTokens {
        val access = response.string("access_token")
        val lifetime = (response["expires_in"] as? JsonPrimitive)?.doubleOrNull
        if (access.isNullOrEmpty() || lifetime == null || lifetime <= 0 || response.string("token_type")?.lowercase() != "bearer") {
            throw ChatGptFailure("ChatGPT returned invalid token credentials")
        }
        return ChatGptTokens(
            accessToken = access,
            refreshToken = response.string("refresh_token") ?: previous?.refreshToken.orEmpty(),
            idToken = response.string("id_token") ?: previous?.idToken.orEmpty(),
            clientId = clientId,
            subject = subject,
            email = email,
            scopes = response.string("scope")?.split(' ')?.filter { it.isNotEmpty() }?.toSet() ?: previous?.scopes.orEmpty(),
            expiresAtMs = System.currentTimeMillis() + (lifetime * 1000).toLong(),
        )
    }

}

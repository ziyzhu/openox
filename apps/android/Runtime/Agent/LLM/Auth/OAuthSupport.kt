package ai.openox.ox.runtime.agent.llm.auth

import android.net.Uri
import java.security.MessageDigest
import java.security.SecureRandom
import java.util.Base64

/** PKCE, form encoding and callback helpers shared by OAuth flows, as iOS OAuthSupport. */
object OAuthSupport {
    data class Pkce(val verifier: String, val challenge: String)

    private val random = SecureRandom()

    fun makePkce(): Pkce {
        val verifier = encoded(ByteArray(32).also(random::nextBytes))
        return Pkce(verifier, encoded(MessageDigest.getInstance("SHA-256").digest(verifier.toByteArray())))
    }

    fun formEncoded(form: Map<String, String>): String =
        form.entries.sortedBy { it.key }.joinToString("&") { (key, value) -> "${Uri.encode(key)}=${Uri.encode(value)}" }

    fun queryValue(name: String, uri: Uri): String? = uri.getQueryParameter(name)

    private fun encoded(bytes: ByteArray) = Base64.getUrlEncoder().withoutPadding().encodeToString(bytes)
}

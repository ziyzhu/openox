package ai.openox.ox.runtime.agent.llm.providers.chatgpt

import ai.openox.ox.runtime.services.string
import java.math.BigInteger
import java.security.KeyFactory
import java.security.Signature
import java.security.spec.RSAPublicKeySpec
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.doubleOrNull

/** Verifies a ChatGPT ID token's RS256 signature, issuer, audience, expiry and nonce, as iOS ChatGPTIDToken. */
object ChatGPTIDToken {
    private val json = Json { ignoreUnknownKeys = true }

    suspend fun validate(idToken: String, clientId: String, nonce: String?, document: suspend (String) -> JsonObject, decoded: (String) -> ByteArray?): Pair<String, String?> {
        val parts = idToken.split('.')
        val header = parts.getOrNull(0)?.let { decoded(it) }?.let { runCatching { json.parseToJsonElement(String(it)) }.getOrNull() } as? JsonObject
        val claims = parts.getOrNull(1)?.let { decoded(it) }?.let { runCatching { json.parseToJsonElement(String(it)) }.getOrNull() } as? JsonObject
        val signature = parts.getOrNull(2)?.let { decoded(it) }
        val keyId = header?.string("kid")
        if (parts.size != 3 || claims == null || signature == null || keyId == null || header.string("alg") != "RS256") throw ChatGptFailure("ChatGPT returned an invalid ID token")
        val metadata = document(ChatGptAccount.CONFIGURATION)
        val keysUrl = metadata.string("jwks_uri")?.takeIf { it.startsWith("https://auth.openai.com/") }
        if (metadata.string("issuer") != ChatGptAccount.ISSUER || keysUrl == null) throw ChatGptFailure("ChatGPT identity configuration is invalid")
        val key = (document(keysUrl)["keys"] as? JsonArray).orEmpty().filterIsInstance<JsonObject>().firstOrNull {
            it.string("kid") == keyId && it.string("kty") == "RSA" && (it.string("use") ?: "sig") == "sig" && (it.string("alg") ?: "RS256") == "RS256"
        }
        val modulus = key?.string("n")?.let { decoded(it) }
        val exponent = key?.string("e")?.let { decoded(it) }
        if (modulus == null || exponent == null) throw ChatGptFailure("ChatGPT ID-token signing key is unavailable")
        val public = KeyFactory.getInstance("RSA").generatePublic(RSAPublicKeySpec(BigInteger(1, modulus), BigInteger(1, exponent)))
        val verified = Signature.getInstance("SHA256withRSA").run {
            initVerify(public)
            update("${parts[0]}.${parts[1]}".toByteArray())
            verify(signature)
        }
        if (!verified) throw ChatGptFailure("ChatGPT ID-token signature could not be verified")
        val audiences = (claims["aud"] as? JsonArray)?.mapNotNull { (it as? JsonPrimitive)?.contentOrNull } ?: listOfNotNull(claims.string("aud"))
        val expiry = (claims["exp"] as? JsonPrimitive)?.doubleOrNull
        val subject = claims.string("sub")
        if (claims.string("iss") != ChatGptAccount.ISSUER || clientId !in audiences || (audiences.size != 1 && claims.string("azp") != clientId) ||
            expiry == null || expiry * 1000 <= System.currentTimeMillis() || subject.isNullOrEmpty() || (nonce != null && claims.string("nonce") != nonce)
        ) throw ChatGptFailure("ChatGPT ID-token identity, expiry, or nonce is invalid")
        return subject to claims.string("email")
    }

}

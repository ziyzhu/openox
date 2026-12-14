package ai.openox.ox.runtime.modelproviders

import ai.openox.ox.diagnostics.OxLog
import java.net.URI
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.intOrNull
import okhttp3.OkHttpClient
import okhttp3.Request

@Serializable
data class CustomLLMProvider(val id: String, val name: String, val url: String)

sealed class CustomLLMProviderError(message: String) : Exception(message) {
    class InvalidURL : CustomLLMProviderError("Enter an HTTP or HTTPS server address.")
    class InvalidResponse : CustomLLMProviderError("The server returned an invalid models response.")
    class RequestFailed(status: Int, message: String) : CustomLLMProviderError(if (message.isEmpty()) "The server returned HTTP $status." else "HTTP $status: $message")
    class NoModels : CustomLLMProviderError("The server did not report any models whose supported_parameters include tools.")
}

object CustomLLMProviderDiscovery {
    fun normalizedBaseURL(value: String): String? {
        val trimmed = value.trim()
        if (trimmed.isEmpty()) return null
        val uri = runCatching { URI(trimmed) }.getOrNull() ?: return null
        val scheme = uri.scheme?.lowercase()
        if ((scheme != "http" && scheme != "https") || uri.host.isNullOrEmpty() || uri.userInfo != null) return null
        val path = uri.rawPath.orEmpty().trim('/')
        return runCatching { URI(scheme, null, uri.host, uri.port, if (path.isEmpty()) "/v1" else "/$path", null, null).toString() }.getOrNull()
    }

    suspend fun models(http: OkHttpClient, baseURL: String, apiKey: String?): List<ModelDefinition> = withContext(Dispatchers.IO) {
        val url = "${baseURL.trimEnd('/')}/models"
        val key = apiKey?.trim().orEmpty()
        val request = Request.Builder().url(url).get().header("Accept", "application/json")
            .apply { if (key.isNotEmpty()) header("Authorization", "Bearer $key") }.build()
        OxLog.info("CustomLLMProvider.models", "method" to "GET", "url" to url)
        http.newBuilder().callTimeout(java.time.Duration.ofSeconds(15)).build().newCall(request).execute().use { response ->
            val body = response.body.string()
            if (!response.isSuccessful) {
                OxLog.error("CustomLLMProvider.models", "outcome" to "failed", "status" to response.code, "bodyChars" to body.length)
                throw CustomLLMProviderError.RequestFailed(response.code, body.take(500))
            }
            val data = (runCatching { Json.parseToJsonElement(body) }.getOrNull() as? JsonObject)?.get("data") as? JsonArray ?: throw CustomLLMProviderError.InvalidResponse()
            val discovered = data.map { it as? JsonObject ?: throw CustomLLMProviderError.InvalidResponse() }.mapNotNull { entry ->
                val id = (entry["id"] as? JsonPrimitive)?.contentOrNull?.trim() ?: throw CustomLLMProviderError.InvalidResponse()
                val parameters = (entry["supported_parameters"] as? JsonArray).orEmpty().mapNotNull { (it as? JsonPrimitive)?.contentOrNull }
                if (id.isEmpty() || "tools" !in parameters) return@mapNotNull null
                val maxContext = (entry["context_length"] as? JsonPrimitive)?.intOrNull?.takeIf { it > 0 } ?: 32_768
                val maxTokens = ((entry["top_provider"] as? JsonObject)?.get("max_completion_tokens") as? JsonPrimitive)?.intOrNull?.takeIf { it > 0 } ?: 4_096
                ModelDefinition(id, (entry["name"] as? JsonPrimitive)?.contentOrNull ?: id, contextTokens = maxContext, outputTokens = minOf(maxTokens, maxContext))
            }
            val unique = discovered.distinctBy { it.id }.sortedBy { it.id }
            if (unique.isEmpty()) throw CustomLLMProviderError.NoModels()
            OxLog.info("CustomLLMProvider.models", "outcome" to "ok", "count" to unique.size)
            unique
        }
    }
}

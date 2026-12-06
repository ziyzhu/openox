package ai.openox.ox.runtime.agent.llm

/** A resolved OpenAI-style endpoint with its request headers, as iOS OpenAIEndpoint. */
data class OpenAIEndpoint(val url: String, val headers: Map<String, String>)

/** The missing-credential failure every keyed provider reports, as iOS OpenAIAuthError. */
object OpenAIAuthError {
    fun missingAPIKey(providerId: String) = ModelFailure("Missing API key for $providerId. Add one in provider settings.", LLMFailureKind.Authentication)
}

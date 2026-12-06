package ai.openox.ox.runtime.agent.llm.providers.xai

/** xAI Responses headers, as iOS XAIResponsesAuth. The SuperGrok token takes precedence over a saved API key. */
object XAIProvider {
    val headers = mapOf("User-Agent" to "Ox/Android")
}

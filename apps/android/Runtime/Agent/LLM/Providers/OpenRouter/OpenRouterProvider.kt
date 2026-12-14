package ai.openox.ox.runtime.agent.llm.providers.openrouter

/** OpenRouter attribution headers, as iOS OpenRouterAuth. The signed-in key takes precedence over a saved API key. */
object OpenRouterProvider {
    val headers = mapOf("HTTP-Referer" to "https://github.com/ziyzhu/openox", "X-OpenRouter-Title" to "Ox")
}

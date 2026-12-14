package ai.openox.ox.runtime.agent.llm.providers.githubcopilot

/** Request headers for Copilot's Responses endpoint, as iOS GitHubCopilotResponsesAuth. */
object GitHubCopilotProvider {
    val headers = mapOf(
        "User-Agent" to "Ox/Android",
        "Openai-Intent" to "conversation-edits",
        "X-GitHub-Api-Version" to GitHubCopilotOAuth.API_VERSION,
        "x-initiator" to "user",
    )
}

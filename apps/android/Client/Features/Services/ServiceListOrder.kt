package ai.openox.ox.client.features.services

object ServiceListOrder {
    private val conversationDomains = listOf(
        "chatgpt.com",
        "claude.ai",
        "gemini.google.com",
        "grok.com",
        "chat.deepseek.com",
        "www.perplexity.ai",
        "copilot.com",
        "www.kimi.com",
        "qwen.ai",
        "doubao.com",
        "chat.z.ai",
        "muse.ai",
    )

    fun rank(domain: String): Int = conversationDomains.indexOf(domain).takeIf { it >= 0 } ?: Int.MAX_VALUE
}

package ai.openox.ox.runtime.agent.llm.providers

/** Claude Pro/Max's required identity system block, as iOS AnthropicProvider; the transport prepends it for that provider. */
object AnthropicProvider {
    const val SUBSCRIPTION_SYSTEM_IDENTITY = "You are Claude Code, Anthropic's official CLI for Claude."
}

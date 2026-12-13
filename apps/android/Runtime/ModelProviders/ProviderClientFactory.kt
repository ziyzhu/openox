package ai.openox.ox.runtime.modelproviders

import ai.openox.ox.runtime.vm.OxFunctionError

object ProviderClientFactory {
    private val adapters = mapOf(
        "chatgpt" to ("https://api.openai.com/v1/" to WireProtocol.Responses),
        "github-copilot" to ("https://api.githubcopilot.com" to WireProtocol.Responses),
        "openrouter" to ("https://openrouter.ai/api/v1" to WireProtocol.ChatCompletions),
        "xai" to ("https://api.x.ai/v1" to WireProtocol.Responses),
    )

    fun validateAdapter(definition: ProviderDefinition) {
        if (definition.api == WireProtocol.Web) throw OxFunctionError("invalid_arguments", "Websites are services, not model providers. Choose an API-backed provider.")
        if (definition.auth.kind != AuthKind.Custom) return
        val expected = adapters[definition.auth.adapter]
        if (expected == null || definition.id != definition.auth.adapter || definition.url.trimEnd('/') != expected.first.trimEnd('/') || definition.api != expected.second) {
            throw OxFunctionError("invalid_arguments", "Invalid provider: custom adapter must use its registered identity, endpoint, and API format")
        }
    }
}

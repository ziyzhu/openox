package ai.openox.ox.runtime.modelproviders

import ai.openox.ox.diagnostics.OxLog
import ai.openox.ox.runtime.agent.llm.ModelTransports
import ai.openox.ox.runtime.agent.llm.providers.chatgpt.ChatGptAccount
import ai.openox.ox.runtime.vm.OxFunctionError
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.add
import kotlinx.serialization.json.addJsonObject
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonArray
import kotlinx.serialization.json.putJsonObject

internal class ProviderFunctions(
    private val providers: ModelProviders,
    private val transports: ModelTransports,
    private val approve: suspend (conversation: Int, prompt: String) -> Boolean,
    /** Presents a native credential form for [entry] and returns the entered key, or null when cancelled. */
    private val credential: suspend (conversation: Int, entry: ProviderEntry) -> String?,
    /** Runs the provider's account sign-in and returns whether it completed. */
    private val signIn: suspend (conversation: Int, entry: ProviderEntry) -> Boolean,
    private val chooseAccount: suspend (conversation: Int, entry: ProviderEntry) -> Boolean,
) {
    private val json = Json { encodeDefaults = false; explicitNulls = false }

    suspend fun call(conversation: Int, name: String, arguments: JsonObject): JsonElement = when (name) {
        "ox.provider.list" -> buildJsonArray { providers.entries.value.forEach { add(summary(it)) } }
        "ox.provider.default" -> buildJsonArray { providers.bundled.forEach { add(json.encodeToJsonElement(ProviderDefinition.serializer(), it.definition)) } }
        "ox.provider.get" -> json.encodeToJsonElement(ProviderDefinition.serializer(), entry(arguments).definition)
        "ox.provider.models" -> ProviderGeneration.models(entry(arguments))
        "ox.provider.schema" -> ProviderDocuments.schema
        "ox.provider.validate" -> {
            val definition = ProviderDocuments.decode(document(arguments))
            buildJsonObject {
                put("id", definition.id)
                put("valid", true)
            }
        }
        "ox.provider.save" -> {
            val definition = failing { providers.save(document(arguments)) }
            buildJsonObject {
                put("id", definition.id)
                put("saved", true)
            }
        }
        "ox.provider.delete" -> {
            val entry = entry(arguments)
            failing { providers.delete(entry.definition.id) }
            buildJsonObject {
                put("id", entry.definition.id)
                put("deleted", true)
            }
        }
        "ox.provider.generate" -> {
            val entry = entry(arguments)
            ProviderGeneration.generate(JsonObject(arguments - "purpose"), entry, providers.credential(entry.definition.id), transports)
        }
        "ox.provider.authenticate" -> authenticate(conversation, entry(arguments))
        "ox.provider.deauthenticate" -> {
            val entry = entry(arguments)
            if (!approve(conversation, "Sign out of ${entry.definition.name} on this device? Ox will stop using its saved credential.")) {
                throw OxFunctionError("permission_denied", "The user did not allow signing out. Stop and do not retry unless the user asks")
            }
            when {
                entry.definition.id == ChatGptAccount.PROVIDER_ID -> providers.chatGpt.signOut()
                entry.definition.auth.adapter == "github-copilot" -> providers.gitHubCopilot.signOut().also { providers.refresh() }
                entry.accountOrKey -> {
                    if (entry.definition.auth.adapter == "xai") providers.xai.signOut() else providers.openRouter.signOut()
                    providers.setKey(entry.definition.id, "")
                }
                entry.definition.auth.kind == AuthKind.OAuth -> providers.oauth(entry.definition)?.signOut().also { providers.refresh() }
                else -> providers.setKey(entry.definition.id, "")
            }
            OxLog.info("provider.deauthenticate", "provider" to entry.definition.id)
            buildJsonObject {
                put("id", entry.definition.id)
                put("status", status(providers.entry(entry.definition.id) ?: entry))
            }
        }
        else -> throw OxFunctionError("unavailable", "$name is not available on this device yet")
    }

    private suspend fun authenticate(conversation: Int, entry: ProviderEntry): JsonElement {
        val id = entry.definition.id
        val status = if (entry.definition.auth.kind == AuthKind.None) "not-required" else {
            val session = ProviderAuthenticationSession(entry.definition)
            session.complete(present(conversation, entry))
            when (val outcome = session.run()) {
                ProviderAuthenticationSession.Outcome.Authenticated, ProviderAuthenticationSession.Outcome.CredentialStored -> outcome.raw
                ProviderAuthenticationSession.Outcome.Cancelled -> throw cancelled()
                ProviderAuthenticationSession.Outcome.Failed -> throw OxFunctionError(
                    "authentication_unavailable",
                    "Provider authentication could not be presented. Ask the user to open provider settings and log in there; do not repeatedly reopen authentication.",
                )
            }
        }
        OxLog.info("provider.authenticate", "provider" to id, "status" to status)
        return buildJsonObject {
            put("id", id)
            put("status", status)
        }
    }

    private suspend fun present(conversation: Int, entry: ProviderEntry): ProviderAuthenticationSession.Outcome = when {
        entry.account || (entry.accountOrKey && chooseAccount(conversation, entry)) ->
            if (signIn(conversation, entry)) ProviderAuthenticationSession.Outcome.Authenticated else ProviderAuthenticationSession.Outcome.Cancelled
        else -> credential(conversation, entry)?.trim()?.takeIf { it.isNotEmpty() }?.let { key ->
            providers.setKey(entry.definition.id, key)
            ProviderAuthenticationSession.Outcome.CredentialStored
        } ?: ProviderAuthenticationSession.Outcome.Cancelled
    }

    private fun cancelled() = OxFunctionError("cancelled", "Provider authentication was cancelled. Stop. Do not reopen authentication unless the user asks.")

    private fun document(arguments: JsonObject): JsonObject =
        arguments["provider"] as? JsonObject ?: throw OxFunctionError("invalid_arguments", "A provider document is required")

    private inline fun <T> failing(body: () -> T): T = try {
        body()
    } catch (error: IllegalStateException) {
        throw OxFunctionError("invalid_arguments", error.message ?: "The provider change failed")
    }

    private fun entry(arguments: JsonObject): ProviderEntry {
        val id = (arguments["id"] as? JsonPrimitive)?.contentOrNull.orEmpty()
        return providers.entry(id) ?: throw OxFunctionError("not_found", "Provider not found: $id. Use ox.provider.list for IDs.")
    }

    private fun status(entry: ProviderEntry): String = when {
        entry.definition.auth.kind == AuthKind.None -> "not-required"
        entry.account && entry.hasKey -> "authenticated"
        entry.hasKey -> "credential-stored"
        entry.definition.needsKey -> "required"
        else -> "optional"
    }

    private fun summary(entry: ProviderEntry): JsonObject {
        val definition = entry.definition
        val bundled = providers.bundled.firstOrNull { it.definition.id == definition.id }
        return buildJsonObject {
            put("id", definition.id)
            put("name", definition.name)
            put("source", providers.source(definition.id))
            put("api", API_NAMES.getValue(definition.api))
            put("url", definition.url)
            put("website", entry.website)
            putJsonArray("regions") { (bundled?.presentation?.regions ?: listOf(providers.region)).sorted().forEach { add(it) } }
            put("inferenceLocation", if (entry.custom) "user-hosted" else "remote")
            put("models", definition.models.size)
            put("availableModels", if (entry.ready) definition.models.size else 0)
            put("authentication", status(entry))
            putJsonObject("access") {
                putJsonArray("methods") {
                    if (entry.account || entry.accountOrKey) add(if (definition.auth.kind == AuthKind.OAuth) "oauth" else "subscription")
                    if (!entry.account) add(if (definition.auth.kind == AuthKind.None) "none" else "api-key")
                }
                put("credentialKind", if (entry.account || definition.auth.kind == AuthKind.None) null else "api-key")
                put("optional", definition.auth.optional)
                put("notice", entry.notice)
            }
            putJsonObject("capabilities") {
                put("supportsTools", true)
                put("canLoadModels", entry.custom || bundled?.discovery != null)
                put("reasoningPolicy", "providerDefault")
            }
            val offer = entry.offer
            val summary = offer?.summary
            if (offer == null || summary == null) put("gettingStarted", null as String?) else putJsonObject("gettingStarted") {
                put("summary", summary)
                put("priority", offer.priority)
                putJsonArray("regions") { (bundled?.presentation?.regions ?: emptyList()).sorted().forEach { add(it) } }
            }
        }
    }

    private companion object {
        val API_NAMES = mapOf(
            WireProtocol.ChatCompletions to "openai-chat-completions", WireProtocol.Responses to "openai-responses",
            WireProtocol.AnthropicMessages to "anthropic-messages", WireProtocol.Gemini to "gemini-generate-content", WireProtocol.Web to "web",
        )
    }
}

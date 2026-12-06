package ai.openox.ox.runtime.modelproviders

import ai.openox.ox.runtime.agent.llm.providers.chatgpt.ChatGptAccount
import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import ai.openox.ox.platform.models.JSONSchemaValidator
import ai.openox.ox.runtime.vm.OxFunctionError
import java.net.URI
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject

@Serializable
enum class WireProtocol {
    @SerialName("openai-chat-completions") ChatCompletions,
    @SerialName("openai-responses") Responses,
    @SerialName("anthropic-messages") AnthropicMessages,
    @SerialName("gemini-generate-content") Gemini,
    @SerialName("web") Web,
}

@Serializable
enum class AuthKind {
    @SerialName("none") None,
    @SerialName("bearer") Bearer,
    @SerialName("api-key") ApiKey,
    @SerialName("oauth") OAuth,
    @SerialName("custom") Custom,
}

@Serializable
data class ProviderAuth(
    val kind: AuthKind,
    val optional: Boolean = false,
    val header: String? = null,
    val adapter: String? = null,
    val flow: String? = null,
    val clientID: String? = null,
    val scopes: List<String>? = null,
    val tokenURL: String? = null,
    val requestEncoding: String? = null,
    val authorizeURL: String? = null,
    val redirectURI: String? = null,
    val authorizeParams: Map<String, String>? = null,
    val deviceAuthorizationURL: String? = null,
)

@Serializable
data class ProviderOptions(
    val headers: Map<String, String> = emptyMap(),
    val extraBody: Map<String, JsonElement> = emptyMap(),
    val maxTokensField: String? = null,
    val reasoningFormat: String? = null,
    val reasoningEffort: String? = null,
    val version: String? = null,
    val beta: List<String> = emptyList(),
    val sessionHeader: String? = null,
    val cachesSystemPrompt: Boolean? = null,
    val cacheRouting: String? = null,
    val streaming: String? = null,
    val accountHeader: String? = null,
)

@Serializable
data class ModelOptions(val replayReasoning: Boolean = false, val adaptiveThinking: Boolean = false, val serviceTier: String? = null, val systemUpdates: Boolean = false)

@Serializable
data class ModelDefinition(
    val id: String,
    val name: String,
    val wireID: String? = null,
    val contextTokens: Int = 32_768,
    val outputTokens: Int = 4_096,
    val reasoningEfforts: List<String> = emptyList(),
    val options: ModelOptions = ModelOptions(),
    val input: List<String>? = null,
    val output: List<String>? = null,
) {
    val wire: String get() = wireID ?: id
}

@Serializable
data class ProviderDefinition(
    val id: String,
    val name: String,
    val url: String,
    val api: WireProtocol,
    val auth: ProviderAuth,
    val options: ProviderOptions = ProviderOptions(),
    val models: List<ModelDefinition> = emptyList(),
) {
    val needsKey: Boolean get() = auth.kind != AuthKind.None && !auth.optional
}

@Serializable
data class ProviderOffer(val summary: String? = null, val priority: Int = Int.MAX_VALUE)

@Serializable
data class ProviderPresentation(
    val website: String? = null,
    val authNotice: String? = null,
    val iconURL: String? = null,
    val regions: List<String> = emptyList(),
    val offer: ProviderOffer? = null,
)

@Serializable
data class BundledProvider(val definition: ProviderDefinition, val presentation: ProviderPresentation = ProviderPresentation(), val discovery: ProviderModelDiscovery? = null)

@Serializable
data class CustomProvider(val id: String, val name: String, val url: String)

data class ProviderEntry(
    val definition: ProviderDefinition,
    val website: String?,
    val notice: String?,
    val custom: Boolean,
    val hasKey: Boolean,
    val iconUrl: String? = null,
    val offer: ProviderOffer? = null,
) {
    val ready: Boolean get() = hasKey || !definition.needsKey
    val account: Boolean get() = definition.id == ChatGptAccount.PROVIDER_ID || definition.auth.adapter == "github-copilot" || definition.auth.kind == AuthKind.OAuth

    /** OpenRouter and xAI accept either an account sign-in or an API key, as iOS acceptsAPIKey with a subscription account. */
    val accountOrKey: Boolean get() = definition.auth.adapter == "openrouter" || definition.auth.adapter == "xai"
}

/** Provider document schema validation and safety rules, as iOS ProviderDefinition.decode/validate. */
object ProviderDocuments {
    internal val lenient = Json { ignoreUnknownKeys = true; explicitNulls = false }
    internal val pretty = Json { prettyPrint = true; explicitNulls = false; encodeDefaults = true }
    private val compact = Json { explicitNulls = false; encodeDefaults = false }

    @Volatile
    private var loadedSchema: JsonElement? = null

    fun install(schema: String) {
        loadedSchema = Json.parseToJsonElement(schema)
    }

    val schema: JsonElement get() = loadedSchema ?: throw IllegalStateException("Missing provider definition schema")

    fun decode(document: JsonElement, schema: JsonElement? = loadedSchema): ProviderDefinition {
        if (schema != null) {
            val violations = JSONSchemaValidator.validate(document, schema, emptyMap())
            if (violations.isNotEmpty()) throw invalid("Invalid provider: ${JSONSchemaValidator.describe(violations)}")
        }
        val definition = runCatching { lenient.decodeFromJsonElement(ProviderDefinition.serializer(), document) }
            .getOrElse { throw invalid("Invalid provider: ${it.message?.lineSequence()?.firstOrNull()}") }
        validate(definition)
        validateAdapter(definition)
        return definition
    }

    /** Encodes only fields that differ from defaults, keeping the schema-required models array. */
    fun encode(definition: ProviderDefinition): JsonObject {
        val encoded = compact.encodeToJsonElement(ProviderDefinition.serializer(), definition) as JsonObject
        return if ("models" in encoded) encoded else JsonObject(encoded + ("models" to JsonArray(emptyList())))
    }

    fun validate(definition: ProviderDefinition) {
        validateUrl(definition.url, "url", allowHttp = true)
        definition.auth.header?.let(::validateHeader)
        definition.options.sessionHeader?.let(::validateHeader)
        definition.options.accountHeader?.let(::validateHeader)
        definition.options.headers.forEach { (key, value) ->
            validateHeader(key)
            if (secretName(key) || '\r' in value || '\n' in value) throw invalid("Invalid provider: options.headers must not contain credentials or line breaks")
        }
        if (OWNED_FIELDS.any { it in definition.options.extraBody } || containsSecret(JsonObject(definition.options.extraBody))) {
            throw invalid("Invalid provider: extraBody overrides an owned request field or contains credential fields")
        }
        if (definition.models.map { it.id }.toSet().size != definition.models.size) throw invalid("Invalid provider: duplicate model IDs")
        definition.models.forEach { model ->
            if (model.outputTokens > model.contextTokens) throw invalid("Invalid provider: models.${model.id}.outputTokens exceeds contextTokens")
            if (model.options.serviceTier != null && definition.api != WireProtocol.Responses) throw invalid("Invalid provider: serviceTier requires openai-responses")
            if (model.options.adaptiveThinking && definition.api != WireProtocol.AnthropicMessages) throw invalid("Invalid provider: adaptiveThinking requires anthropic-messages")
            if (model.options.replayReasoning && definition.api != WireProtocol.ChatCompletions) throw invalid("Invalid provider: replayReasoning requires openai-conversation-completions")
            if (model.options.systemUpdates && definition.api == WireProtocol.Gemini) throw invalid("Invalid provider: systemUpdates is unavailable for gemini-generate-content")
        }
        if (definition.auth.kind == AuthKind.OAuth) {
            listOf("tokenURL" to definition.auth.tokenURL, "authorizeURL" to definition.auth.authorizeURL, "deviceAuthorizationURL" to definition.auth.deviceAuthorizationURL)
                .forEach { (field, endpoint) -> endpoint?.let { validateUrl(it, field, allowHttp = false) } }
            val params = definition.auth.authorizeParams.orEmpty().keys
            if (params.any { it in RESERVED_OAUTH || secretName(it) }) throw invalid("Invalid provider: authorizeParams overrides OAuth fields or contains credentials")
            definition.auth.redirectURI?.let { redirect ->
                val callback = runCatching { URI(redirect) }.getOrNull()
                if (callback?.scheme == null || callback.userInfo != null || callback.fragment != null) throw invalid("Invalid provider: redirectURI is not a callback URI")
            }
        }
        if (definition.options.streaming == "websocket-with-sse-fallback" && definition.auth.kind != AuthKind.Custom) {
            throw invalid("Invalid provider: WebSocket account routing requires a registered custom adapter")
        }
    }

    fun validateAdapter(definition: ProviderDefinition) {
        if (definition.api == WireProtocol.Web) throw invalid("Websites are services, not model providers. Choose an API-backed provider.")
        if (definition.auth.kind != AuthKind.Custom) return
        val expected = ADAPTERS[definition.auth.adapter]
        if (expected == null || definition.id != definition.auth.adapter || definition.url.trimEnd('/') != expected.first.trimEnd('/') || definition.api != expected.second) {
            throw invalid("Invalid provider: custom adapter must use its registered identity, endpoint, and API format")
        }
    }

    private fun validateUrl(url: String, field: String, allowHttp: Boolean) {
        val uri = runCatching { URI(url) }.getOrNull()
        val scheme = uri?.scheme
        val development = ai.openox.ox.BuildConfig.DEBUG && uri?.host in setOf("127.0.0.1", "localhost")
        if (uri == null || !(scheme == "https" || ((allowHttp || development) && scheme == "http")) || uri.host.isNullOrEmpty() || uri.userInfo != null || uri.query != null || uri.fragment != null) {
            throw invalid("Invalid provider: $field must be a public endpoint without credentials, query, or fragment")
        }
    }

    private fun validateHeader(value: String) {
        if (value.isEmpty() || value.any { it !in HEADER_CHARACTERS }) throw invalid("Invalid provider: invalid HTTP header name")
    }

    private fun secretName(name: String): Boolean {
        val normalized = name.lowercase().replace('-', '_')
        return normalized in SECRET_NAMES || normalized.endsWith("_api_key")
    }

    private fun containsSecret(value: JsonElement): Boolean = when (value) {
        is JsonObject -> value.any { (key, child) -> secretName(key) || containsSecret(child) }
        is JsonArray -> value.any(::containsSecret)
        else -> false
    }

    private fun invalid(message: String) = OxFunctionError("invalid_arguments", message)

    private val OWNED_FIELDS = setOf("model", "messages", "input", "tools", "stream", "max_tokens", "max_completion_tokens", "max_output_tokens", "contents", "system", "systemInstruction")
    private val RESERVED_OAUTH = setOf("client_id", "response_type", "redirect_uri", "scope", "state", "nonce", "code_challenge", "code_challenge_method")
    private val SECRET_NAMES = setOf("authorization", "proxy_authorization", "cookie", "set_cookie", "api_key", "apikey", "access_token", "refresh_token", "id_token", "client_secret", "password", "secret")
    private val HEADER_CHARACTERS = (('a'..'z') + ('A'..'Z') + ('0'..'9')).toSet() + "!#$%&'*+-.^_`|~".toSet()
    private val ADAPTERS = mapOf(
        "chatgpt" to ("https://api.openai.com/v1/" to WireProtocol.Responses),
        "github-copilot" to ("https://api.githubcopilot.com" to WireProtocol.Responses),
        "openrouter" to ("https://openrouter.ai/api/v1" to WireProtocol.ChatCompletions),
        "xai" to ("https://api.x.ai/v1" to WireProtocol.Responses),
    )
}

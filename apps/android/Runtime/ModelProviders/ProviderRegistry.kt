package ai.openox.ox.runtime.modelproviders

import ai.openox.ox.platform.models.AppRegion
import ai.openox.ox.runtime.credentials.ProviderKeys
import ai.openox.ox.runtime.storage.AppStoragePaths
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.serialization.Serializable
import kotlinx.serialization.builtins.MapSerializer
import kotlinx.serialization.builtins.serializer
import ai.openox.ox.diagnostics.OxLog
import ai.openox.ox.runtime.agent.llm.providers.chatgpt.ChatGptAccount
import ai.openox.ox.runtime.agent.llm.providers.githubcopilot.GitHubCopilotSubscriptionAccount
import ai.openox.ox.runtime.agent.llm.providers.openrouter.OpenRouterSubscriptionAccount
import ai.openox.ox.runtime.agent.llm.providers.xai.XAISubscriptionAccount
import ai.openox.ox.runtime.services.ServiceIcons
import ai.openox.ox.runtime.services.string
import android.content.Context
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import androidx.core.content.edit
import java.net.URI
import java.security.KeyStore
import java.util.UUID
import java.util.concurrent.TimeUnit
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.withContext
import kotlinx.serialization.builtins.ListSerializer
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull
import java.io.File
import java.nio.file.Files
import java.nio.file.StandardCopyOption
import okhttp3.OkHttpClient
import okhttp3.Request

@Serializable
data class ModelSelection(val providerID: String, val modelID: String, val reasoningEffort: String? = null)

/** The Profile's providers.json (format 2): saved provider definitions and the default model, as iOS ProviderCatalog. */
@Serializable
data class ProviderCatalog(val format: Int = 2, val providers: List<JsonObject> = emptyList(), val defaultModel: ModelSelection? = null) {
    fun validate() {
        val ids = providers.map { (it["id"] as? JsonPrimitive)?.contentOrNull }
        if (format != 2 || ids.any { it == null } || ids.toSet().size != ids.size) throw IllegalStateException("Invalid or unsupported provider catalog")
        providers.forEach { ProviderDocuments.decode(it, null) }
    }

    fun save(file: File) {
        validate()
        file.parentFile?.mkdirs()
        val staged = File(file.parentFile, ".${file.name}.tmp")
        staged.writeText(ProviderDocuments.pretty.encodeToString(serializer(), this) + "\n")
        Files.move(staged.toPath(), file.toPath(), StandardCopyOption.REPLACE_EXISTING, StandardCopyOption.ATOMIC_MOVE)
    }

    companion object {
        fun load(file: File): ProviderCatalog {
            if (!file.isFile) return ProviderCatalog()
            return ProviderDocuments.lenient.decodeFromString(serializer(), file.readText()).also { it.validate() }
        }
    }
}

class ModelProviders private constructor(context: Context) {
    private val application = context.applicationContext
    private val preferences = application.getSharedPreferences("providers", Context.MODE_PRIVATE)
    private val keys = ProviderKeys(application)
    private val json = Json { ignoreUnknownKeys = true }
    private val discovered = mutableMapOf<String, List<ModelDefinition>>()
    private val paths = AppStoragePaths(application)
    private val bundledDiscovered: MutableMap<String, DiscoveredModels> =
        runCatching { json.decodeFromString(MapSerializer(String.serializer(), DiscoveredModels.serializer()), paths.discoveredModels.readText()) }.getOrNull().orEmpty().toMutableMap()
    private var modelCatalog: ProviderModelCatalog? = ProviderModelCatalog.load(paths.providerModelCatalog)

    /** The active Profile's providers.json; LocalHost points this at the Profile's .ox folder. */
    @Volatile
    var catalogFile: File? = null
        set(value) {
            field = value
            reloadCatalog()
        }
    private var catalog = ProviderCatalog()
    private var catalogAvailable = true
    private val catalogLock = Mutex()

    @Serializable
    data class DiscoveredModels(val fetchedAtMs: Long, val models: List<ModelDefinition>)
    init {
        runCatching { ProviderDocuments.install(application.assets.open("agent/provider-definition.schema.json").bufferedReader().use { it.readText() }) }
            .onFailure { OxLog.error("providers.schema.unavailable", "message" to it.message) }
    }

    internal val bundled: List<BundledProvider> by lazy {
        val text = application.assets.open("agent/providers.json").bufferedReader().use { it.readText() }
        json.decodeFromString(ListSerializer(BundledProvider.serializer()), text)
            .filter { it.definition.api in SUPPORTED_PROTOCOLS && (it.definition.auth.kind in SUPPORTED_AUTH || it.definition.auth.adapter in KEYED_ADAPTERS || it.definition.auth.adapter in ACCOUNT_ADAPTERS) }
            .sortedByDescending { it.definition.id == ChatGptAccount.PROVIDER_ID }
    }

    val http: OkHttpClient = OkHttpClient.Builder().readTimeout(STREAM_IDLE_SECONDS, TimeUnit.SECONDS).build()

    val chatGpt = ChatGptAccount(keys, preferences, http)

    val gitHubCopilot = GitHubCopilotSubscriptionAccount(keys, http)

    val openRouter = OpenRouterSubscriptionAccount(keys, http)

    val xai = XAISubscriptionAccount(keys, http)

    private val oauthAccounts = java.util.concurrent.ConcurrentHashMap<String, ProviderOAuthAccount>()

    /** The OAuth account for a provider whose auth kind is oauth (Claude Pro/Max, Kimi For Coding), as iOS ProviderOAuthAccount. */
    fun oauth(definition: ProviderDefinition): ProviderOAuthAccount? =
        if (definition.auth.kind == AuthKind.OAuth) oauthAccounts.getOrPut(definition.id) { ProviderOAuthAccount(definition, keys, http) } else null

    private val _entries = MutableStateFlow<List<ProviderEntry>>(emptyList())
    val entries: StateFlow<List<ProviderEntry>> = _entries.asStateFlow()

    var endpointOverrides: Map<String, String> = emptyMap()

    val icons = ServiceIcons(java.io.File(application.cacheDir, "provider-icons"), http)

    var region: String
        get() = preferences.getString(REGION_KEY, null)?.takeIf { it in REGIONS } ?: AppRegion.get(application).region.value
        set(value) {
            preferences.edit { putString(REGION_KEY, value) }
            OxLog.info("providers.region", "region" to value)
            refresh()
        }

    var defaultModel: Pair<String, String>?
        get() = preferences.getString(DEFAULT_PROVIDER_KEY, null)?.let { provider -> preferences.getString(DEFAULT_MODEL_KEY, null)?.let { provider to it } }
        set(value) {
            preferences.edit {
                putString(DEFAULT_PROVIDER_KEY, value?.first)
                putString(DEFAULT_MODEL_KEY, value?.second)
            }
            OxLog.info("providers.default", "provider" to value?.first, "model" to value?.second)
        }

    fun reloadCatalog() {
        val file = catalogFile
        try {
            catalog = file?.let(ProviderCatalog::load) ?: ProviderCatalog()
            catalogAvailable = true
        } catch (error: Exception) {
            catalog = ProviderCatalog()
            catalogAvailable = false
            OxLog.error("providers.catalog.unavailable", "message" to error.message)
        }
        refresh()
    }

    private fun saved(): Map<String, ProviderDefinition> = catalog.providers.mapNotNull { document ->
        runCatching { ProviderDocuments.decode(document) }.onFailure { OxLog.error("providers.catalog.invalid", "message" to it.message) }.getOrNull()
    }.associateBy { it.id }

    fun source(providerId: String): String = when {
        catalog.providers.any { (it["id"] as? JsonPrimitive)?.contentOrNull == providerId } -> if (bundled.any { it.definition.id == providerId }) "override" else "added"
        customProviders().any { it.id == providerId } -> "added"
        else -> "bundled"
    }

    fun refresh() {
        val region = region
        val replacements = saved()
        val catalog = bundled.filter { region in it.presentation.regions }.map {
            val signedIn = (it.definition.id == ChatGptAccount.PROVIDER_ID && chatGpt.state.value is ChatGptAccount.State.SignedIn) ||
                (it.definition.auth.adapter == GitHubCopilotSubscriptionAccount.PROVIDER_ID && gitHubCopilot.isSignedIn) ||
                (it.definition.auth.adapter == OpenRouterSubscriptionAccount.PROVIDER_ID && openRouter.isSignedIn) ||
                (it.definition.auth.adapter == XAISubscriptionAccount.PROVIDER_ID && xai.isSignedIn) || oauth(it.definition)?.isSignedIn == true
            val definition = replacements[it.definition.id]?.let { saved -> saved.copy(options = merged(saved.options, it.definition.options)) } ?: it.definition
            ProviderEntry(
                withDiscoveredModels(resolved(definition), it), it.presentation.website, it.presentation.authNotice, custom = false, hasKey = signedIn || keys.has(it.definition.id),
                iconUrl = it.presentation.iconURL, offer = it.presentation.offer,
            )
        }
        val bundledIds = bundled.map { it.definition.id }.toSet()
        val added = replacements.values.filter { it.id !in bundledIds }.map { definition ->
            ProviderEntry(resolved(definition), website = null, notice = null, custom = true, hasKey = keys.has(definition.id) || oauth(definition)?.isSignedIn == true)
        }
        val custom = customProviders().map { provider ->
            val definition = ProviderDefinition(
                provider.id, provider.name, provider.url, WireProtocol.ChatCompletions, ProviderAuth(AuthKind.Bearer, optional = true),
                models = synchronized(discovered) { discovered[provider.id].orEmpty() },
            )
            ProviderEntry(definition, website = null, notice = null, custom = true, hasKey = keys.has(provider.id))
        }
        _entries.value = custom + added + catalog
    }

    /** Saved options keep bundled defaults for fields they omit, like iOS withBundledOptions. */
    private fun merged(saved: ProviderOptions, defaults: ProviderOptions): ProviderOptions = ProviderOptions(
        headers = saved.headers.ifEmpty { defaults.headers }, extraBody = saved.extraBody.ifEmpty { defaults.extraBody },
        maxTokensField = saved.maxTokensField ?: defaults.maxTokensField, reasoningFormat = saved.reasoningFormat ?: defaults.reasoningFormat,
        reasoningEffort = saved.reasoningEffort ?: defaults.reasoningEffort, version = saved.version ?: defaults.version,
        beta = saved.beta.ifEmpty { defaults.beta }, sessionHeader = saved.sessionHeader ?: defaults.sessionHeader,
        cachesSystemPrompt = saved.cachesSystemPrompt ?: defaults.cachesSystemPrompt, cacheRouting = saved.cacheRouting ?: defaults.cacheRouting,
        streaming = saved.streaming ?: defaults.streaming, accountHeader = saved.accountHeader ?: defaults.accountHeader,
    )

    /** Saves a provider definition as an override or a new provider, as iOS ProviderRegistry.save. */
    @Synchronized
    fun save(document: JsonObject): ProviderDefinition {
        val definition = ProviderDocuments.decode(document)
        if (definition.api !in SUPPORTED_PROTOCOLS) throw IllegalStateException("${definition.api.name} providers are not available on this device yet")
        val stored = if (canDiscoverModels(definition.id)) definition.copy(models = emptyList()) else definition
        val encoded = ProviderDocuments.encode(stored)
        val providers = catalog.providers.filterNot { (it["id"] as? JsonPrimitive)?.contentOrNull == definition.id }
        val index = catalog.providers.indexOfFirst { (it["id"] as? JsonPrimitive)?.contentOrNull == definition.id }
        persist(catalog.copy(providers = if (index < 0) providers + encoded else providers.toMutableList().apply { add(index, encoded) }))
        OxLog.info("providers.save", "provider" to definition.id, "models" to stored.models.size)
        return definition
    }

    /** Removes a saved override or added provider and its credential, as iOS ProviderRegistry.delete. */
    @Synchronized
    fun delete(providerId: String) {
        if (catalog.providers.none { (it["id"] as? JsonPrimitive)?.contentOrNull == providerId }) throw IllegalStateException("Provider has no saved override: $providerId")
        val next = catalog.copy(
            providers = catalog.providers.filterNot { (it["id"] as? JsonPrimitive)?.contentOrNull == providerId },
            defaultModel = catalog.defaultModel?.takeIf { it.providerID != providerId },
        )
        persist(next)
        keys.remove(providerId)
        keys.remove("oauth:$providerId")
        oauthAccounts.remove(providerId)
        OxLog.info("providers.delete", "provider" to providerId)
    }

    /** The saved catalog, for app/providers.json, as iOS ProviderCatalog.load. */
    val savedCatalog: ProviderCatalog get() = catalog

    /** Replaces the whole catalog from app/providers.json after validation, as iOS ProviderRegistry.replaceConfiguration. */
    fun replaceCatalog(next: ProviderCatalog, expected: ProviderCatalog) {
        if (catalog != expected) throw IllegalStateException("provider configuration changed externally")
        next.validate()
        persist(next)
        next.defaultModel?.let { defaultModel = it.providerID to it.modelID }
        OxLog.info("providers.replace", "providers" to next.providers.size)
    }

    private fun persist(next: ProviderCatalog) {
        val file = catalogFile ?: throw IllegalStateException("No Profile is open")
        if (!catalogAvailable) throw IllegalStateException("Provider catalog is unavailable. Open a compatible Ox version before making changes.")
        if (ProviderCatalog.load(file) != catalog) throw IllegalStateException("provider configuration changed externally")
        next.save(file)
        catalog = next
        refresh()
    }

    fun entry(providerId: String): ProviderEntry? = _entries.value.firstOrNull { it.definition.id == providerId }

    suspend fun credential(providerId: String): String? = when {
        providerId == ChatGptAccount.PROVIDER_ID -> chatGpt.accessToken()
        providerId == GitHubCopilotSubscriptionAccount.PROVIDER_ID -> gitHubCopilot.accessToken()
        providerId == OpenRouterSubscriptionAccount.PROVIDER_ID && openRouter.isSignedIn -> openRouter.apiKey()
        providerId == XAISubscriptionAccount.PROVIDER_ID && xai.isSignedIn -> xai.validToken()
        else -> entry(providerId)?.definition?.let(::oauth)?.takeIf { it.isSignedIn }?.accessToken() ?: keys.read(providerId)
    }

    fun setKey(providerId: String, value: String) {
        if (value.isBlank()) keys.remove(providerId) else keys.write(providerId, value.trim())
        OxLog.info("providers.key", "provider" to providerId, "present" to value.isNotBlank())
        refresh()
    }

    fun normalized(address: String): Result<String> = runCatching {
        val uri = URI(address.trim())
        require(uri.scheme == "https" || uri.scheme == "http") { "Enter an http:// or https:// address" }
        require(!uri.host.isNullOrEmpty()) { "The address needs a host name" }
        val trimmed = address.trim().trimEnd('/')
        if (uri.path.isNullOrEmpty() || uri.path == "/") "$trimmed/v1" else trimmed
    }

    suspend fun models(address: String, key: String?): Result<List<ModelDefinition>> = withContext(Dispatchers.IO) {
        runCatching {
            val request = Request.Builder().url("$address/models").apply { key?.takeIf { it.isNotBlank() }?.let { header("Authorization", "Bearer ${it.trim()}") } }.build()
            http.newCall(request).execute().use { response ->
                check(response.isSuccessful) { "The server answered HTTP ${response.code}" }
                val body = json.parseToJsonElement(response.body.string()) as? JsonObject
                val found = (body?.get("data") as? JsonArray).orEmpty().mapNotNull { ((it as? JsonObject)?.get("id") as? JsonPrimitive)?.contentOrNull }.map { ModelDefinition(it, it) }
                check(found.isNotEmpty()) { "The server listed no models" }
                found
            }
        }.onFailure { OxLog.warning("providers.models.failed", "message" to it.message?.take(120)) }
    }

    fun addCustom(name: String, address: String, key: String?, models: List<ModelDefinition>): CustomProvider {
        val provider = CustomProvider("custom:${UUID.randomUUID().toString().lowercase()}", name.trim(), address)
        saveCustom(customProviders() + provider)
        if (!key.isNullOrBlank()) keys.write(provider.id, key.trim())
        synchronized(discovered) { discovered[provider.id] = models }
        OxLog.info("providers.custom.added", "provider" to provider.id, "models" to models.size)
        refresh()
        return provider
    }

    fun removeCustom(providerId: String) {
        saveCustom(customProviders().filterNot { it.id == providerId })
        keys.remove(providerId)
        synchronized(discovered) { discovered.remove(providerId) }
        OxLog.info("providers.custom.removed", "provider" to providerId)
        refresh()
    }

    suspend fun discover() {
        customProviders().forEach { provider ->
            val models = withContext(Dispatchers.IO) {
                runCatching {
                    val request = Request.Builder().url("${provider.url}/models").apply {
                        keys.read(provider.id)?.let { header("Authorization", "Bearer $it") }
                    }.build()
                    http.newCall(request).execute().use { response ->
                        check(response.isSuccessful) { "HTTP ${response.code}" }
                        val body = json.parseToJsonElement(response.body.string()) as JsonObject
                        (body["data"] as? JsonArray).orEmpty().mapNotNull { ((it as? JsonObject)?.get("id") as? JsonPrimitive)?.contentOrNull }
                            .map { ModelDefinition(it, it) }
                    }
                }.onFailure { OxLog.warning("providers.discover.failed", "provider" to provider.id, "message" to it.message) }.getOrNull()
            } ?: return@forEach
            synchronized(discovered) { discovered[provider.id] = models }
        }
        refresh()
    }

    private fun withDiscoveredModels(definition: ProviderDefinition, bundled: BundledProvider): ProviderDefinition {
        if (bundled.discovery == null) return definition
        val models = synchronized(bundledDiscovered) { bundledDiscovered[definition.id]?.models.orEmpty() }
        val available = if (definition.auth.adapter == GitHubCopilotSubscriptionAccount.PROVIDER_ID) gitHubCopilot.cachedAvailableModelIDs else null
        return definition.copy(models = available?.let { ids -> models.filter { it.wire in ids } } ?: models)
    }

    fun canDiscoverModels(providerId: String): Boolean = bundled.any { it.definition.id == providerId && it.discovery != null }

    suspend fun refreshModels(providerId: String): Int {
        val entry = bundled.firstOrNull { it.definition.id == providerId } ?: throw IllegalStateException("Model discovery is unavailable for this provider")
        val discovery = entry.discovery ?: throw IllegalStateException("Model discovery is unavailable for this provider")
        refreshModelCatalogIfStale()
        val credential = credential(providerId)
        val definition = resolved(entry.definition)
        val headers = buildMap {
            putAll(definition.options.headers)
            if (credential != null) {
                if (definition.auth.kind == AuthKind.ApiKey) put(definition.auth.header ?: "x-api-key", credential) else put("Authorization", "Bearer $credential")
            }
        }
        val models = withContext(Dispatchers.IO) { discovery.models(definition, headers, modelCatalog?.models(discovery.catalog).orEmpty(), http) }
        synchronized(bundledDiscovered) {
            bundledDiscovered[providerId] = DiscoveredModels(System.currentTimeMillis(), models)
            runCatching {
                paths.discoveredModels.parentFile?.mkdirs()
                paths.discoveredModels.writeText(json.encodeToString(MapSerializer(String.serializer(), DiscoveredModels.serializer()), bundledDiscovered))
            }.onFailure { OxLog.warning("providers.discover.cacheWriteFailed", "provider" to providerId, "message" to it.message) }
        }
        refresh()
        OxLog.info("providers.discover", "provider" to providerId, "models" to models.size)
        return models.size
    }

    suspend fun refreshModelsIfStale(providerId: String) {
        if (!canDiscoverModels(providerId) || !(keys.has(providerId) || entry(providerId)?.hasKey == true)) return
        val fetched = synchronized(bundledDiscovered) { bundledDiscovered[providerId]?.fetchedAtMs }
        if (fetched != null && System.currentTimeMillis() - fetched <= DISCOVERY_INTERVAL_MS) return
        try {
            refreshModels(providerId)
        } catch (error: CancellationException) {
            throw error
        } catch (error: Exception) {
            OxLog.warning("providers.discover.failed", "provider" to providerId, "message" to error.message?.take(200))
        }
    }

    suspend fun refreshStaleModels() {
        bundled.forEach { refreshModelsIfStale(it.definition.id) }
    }

    private suspend fun refreshModelCatalogIfStale() = catalogLock.withLock {
        val names = bundled.mapNotNull { it.discovery?.catalog }.toSet()
        if (modelCatalog?.isStale(names) == false) return@withLock
        try {
            val next = ProviderModelCatalog.fetch(names, modelCatalog, http)
            modelCatalog = next
            next.save(paths.providerModelCatalog)
            OxLog.info("providers.modelCatalog", "catalogs" to next.catalogs.size, "models" to next.catalogs.values.sumOf { it.size })
        } catch (error: CancellationException) {
            throw error
        } catch (error: Exception) {
            OxLog.warning("providers.modelCatalog.failed", "message" to error.message?.take(200))
        }
    }

    private fun resolved(definition: ProviderDefinition): ProviderDefinition =
        endpointOverrides[definition.id]?.let { definition.copy(url = it) } ?: definition

    private fun customProviders(): List<CustomProvider> =
        preferences.getString(CUSTOM_KEY, null)?.let { runCatching { json.decodeFromString(ListSerializer(CustomProvider.serializer()), it) }.getOrNull() }.orEmpty()

    private fun saveCustom(providers: List<CustomProvider>) =
        preferences.edit { putString(CUSTOM_KEY, json.encodeToString(ListSerializer(CustomProvider.serializer()), providers)) }

    companion object {
        private const val CUSTOM_KEY = "custom"
        private const val REGION_KEY = "region"
        val REGIONS = AppRegion.REGIONS
        private const val DEFAULT_PROVIDER_KEY = "defaultProvider"
        private const val DEFAULT_MODEL_KEY = "defaultModel"
        private const val STREAM_IDLE_SECONDS = 120L
        private const val DISCOVERY_INTERVAL_MS = 12L * 60 * 60 * 1000
        private val SUPPORTED_PROTOCOLS = setOf(WireProtocol.ChatCompletions, WireProtocol.Responses, WireProtocol.AnthropicMessages, WireProtocol.Gemini)
        private val SUPPORTED_AUTH = setOf(AuthKind.Bearer, AuthKind.ApiKey, AuthKind.OAuth)
        private val KEYED_ADAPTERS = setOf("openrouter", "xai")
        private val ACCOUNT_ADAPTERS = setOf(ChatGptAccount.PROVIDER_ID, GitHubCopilotSubscriptionAccount.PROVIDER_ID)

        @Volatile
        private var instance: ModelProviders? = null

        fun get(context: Context): ModelProviders = instance ?: synchronized(this) {
            instance ?: ModelProviders(context).also {
                it.refresh()
                instance = it
            }
        }
    }
}

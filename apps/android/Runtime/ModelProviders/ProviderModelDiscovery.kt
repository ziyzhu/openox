package ai.openox.ox.runtime.modelproviders

import ai.openox.ox.diagnostics.OxLog
import java.io.File
import java.util.concurrent.TimeUnit
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.intOrNull
import okhttp3.OkHttpClient
import okhttp3.Request

@Serializable
data class ProviderModelDiscovery(val format: Format, val catalog: String? = null, val rules: List<Rule> = emptyList()) {
    @Serializable
    enum class Format {
        @SerialName("openai") OpenAI, @SerialName("gemini") Gemini, @SerialName("chatgpt") ChatGPT, @SerialName("anthropic") Anthropic;

        val listKey: String get() = if (this == Gemini || this == ChatGPT) "models" else "data"
        val impliesTools: Boolean get() = this == ChatGPT || this == Anthropic
    }

    @Serializable
    data class Rule(val match: String, val exclude: Boolean? = null, val options: ModelOptions? = null, val outputTokens: Int? = null) {
        private val pattern: Regex by lazy { Regex(match.split('*').joinToString(".*") { Regex.escape(it) }) }

        fun matches(id: String): Boolean = pattern.matches(id)
    }

    fun models(definition: ProviderDefinition, headers: Map<String, String>, known: Map<String, CatalogModel>, http: OkHttpClient): List<ModelDefinition> {
        val query = when (format) {
            Format.Gemini -> "?pageSize=1000"
            Format.Anthropic -> "?limit=1000"
            else -> ""
        }
        val request = Request.Builder().url(definition.url.trimEnd('/') + "/models" + query).header("Accept", "application/json").apply {
            headers.forEach { (name, value) -> header(name, value) }
            if (format == Format.Anthropic) {
                header("anthropic-version", definition.options.version ?: "2023-06-01")
                if (definition.options.beta.isNotEmpty()) header("anthropic-beta", definition.options.beta.joinToString(","))
            }
        }.build()
        val client = http.newBuilder().callTimeout(30, TimeUnit.SECONDS).build()
        return client.newCall(request).execute().use { response ->
            if (!response.isSuccessful) throw IllegalStateException("The provider's model list returned HTTP ${response.code}")
            val body = Json.parseToJsonElement(response.body.string()) as? JsonObject
            val entries = body?.get(format.listKey) as? JsonArray ?: throw IllegalStateException("The provider returned a malformed model list")
            entries.mapNotNull { (it as? JsonObject)?.let { entry -> model(entry, known) } }
        }
    }

    private fun model(entry: JsonObject, known: Map<String, CatalogModel>): ModelDefinition? {
        val id = identifier(entry) ?: return null
        if (!listed(entry) || rules.any { it.exclude == true && it.matches(id) }) return null
        val catalogModel = known[id]
        if (!(toolSupport(entry) ?: (catalogModel != null || format.impliesTools))) return null
        val input = modalities(entry, "input_modalities") ?: modalities(entry, "architecture.input_modalities") ?: catalogModel?.input ?: setOf("text")
        val output = modalities(entry, "output_modalities") ?: modalities(entry, "architecture.output_modalities") ?: catalogModel?.output ?: setOf("text")
        val cap = rules.firstOrNull { it.matches(id) && it.outputTokens != null }?.outputTokens
        if ("text" !in input || "text" !in output) return null
        val context = integer(entry, CONTEXT_KEYS) ?: catalogModel?.maxContext ?: return null
        val limit = integer(entry, OUTPUT_KEYS) ?: catalogModel?.maxTokens ?: cap ?: return null
        val efforts = reasoningEfforts(entry) ?: catalogModel?.reasoningEfforts.orEmpty()
        val name = (if (format == Format.ChatGPT) entry.text("display_name") else null)
            ?: catalogModel?.displayName ?: listOf("display_name", "displayName", "name").firstNotNullOfOrNull { entry.text(it)?.ifEmpty { null } } ?: id
        return ModelDefinition(
            id = id, name = name, contextTokens = context, outputTokens = minOf(limit, cap ?: limit, context), reasoningEfforts = efforts,
            options = rules.firstOrNull { it.matches(id) && it.options != null }?.options ?: ModelOptions(),
        )
    }

    private fun identifier(entry: JsonObject): String? = when (format) {
        Format.Gemini -> entry.text("name")?.removePrefix("models/")
        Format.ChatGPT -> entry.text("slug")
        else -> entry.text("id")
    }

    private fun listed(entry: JsonObject): Boolean {
        if (format == Format.ChatGPT && entry.text("visibility") != "list") return false
        if (entry.text("visibility") == "hide" || entry.text("status") == "Shutdown") return false
        if ((entry["model_picker_enabled"] as? JsonPrimitive)?.booleanOrNull == false || (value(entry, "policy.state") as? JsonPrimitive)?.contentOrNull == "disabled") return false
        (entry["supportedGenerationMethods"] as? JsonArray)?.let { methods -> return methods.any { (it as? JsonPrimitive)?.contentOrNull == "generateContent" } }
        return true
    }

    private fun toolSupport(entry: JsonObject): Boolean? {
        (entry["supported_parameters"] as? JsonArray)?.let { parameters -> return parameters.any { (it as? JsonPrimitive)?.contentOrNull == "tools" } }
        return (value(entry, "features.tools.function_calling") as? JsonPrimitive)?.booleanOrNull
            ?: (value(entry, "capabilities.supports.tool_calls") as? JsonPrimitive)?.booleanOrNull
    }

    private fun reasoningEfforts(entry: JsonObject): List<String>? {
        (entry["supported_reasoning_levels"] as? JsonArray)?.let { levels -> return levels.mapNotNull { (it as? JsonObject)?.text("effort") } }
        return (value(entry, "reasoning_efforts.valid_efforts") as? JsonArray ?: value(entry, "effort.supported_levels") as? JsonArray)
            ?.mapNotNull { (it as? JsonPrimitive)?.contentOrNull }
    }

    private fun modalities(entry: JsonObject, path: String): Set<String>? =
        (value(entry, path) as? JsonArray)?.mapNotNull { (it as? JsonPrimitive)?.contentOrNull?.let { name -> if (name == "file") "pdf" else name } }?.toSet()

    private fun integer(entry: JsonObject, paths: List<String>): Int? = paths.firstNotNullOfOrNull { path -> (value(entry, path) as? JsonPrimitive)?.intOrNull?.takeIf { it > 0 } }

    private fun value(entry: JsonObject, path: String): JsonElement? = path.split('.').fold(entry as JsonElement?) { current, key -> (current as? JsonObject)?.get(key) }

    private fun JsonObject.text(key: String): String? = (this[key] as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull

    private companion object {
        val CONTEXT_KEYS = listOf("context_window", "context_length", "inputTokenLimit", "max_input_tokens", "top_provider.context_length", "capabilities.limits.max_context_window_tokens")
        val OUTPUT_KEYS = listOf("max_output_tokens", "outputTokenLimit", "top_provider.max_completion_tokens", "capabilities.limits.max_output_tokens")
    }
}

@Serializable
data class CatalogModel(
    val id: String,
    val displayName: String,
    val maxTokens: Int,
    val maxContext: Int,
    val reasoningEfforts: List<String> = emptyList(),
    val input: Set<String> = setOf("text"),
    val output: Set<String> = setOf("text"),
)

@Serializable
data class ProviderModelCatalog(val etag: String? = null, val fetchedAtMs: Long, val catalogs: Map<String, List<CatalogModel>>) {
    fun covers(names: Set<String>): Boolean = catalogs.keys.containsAll(names)

    fun isStale(names: Set<String>): Boolean = !covers(names) || System.currentTimeMillis() - fetchedAtMs > REFRESH_INTERVAL_MS

    fun models(name: String?): Map<String, CatalogModel> = name?.let { catalogs[it] }.orEmpty().associateBy { it.id }

    fun save(file: File) {
        file.parentFile?.mkdirs()
        val staged = File(file.parentFile, "${file.name}.tmp")
        staged.writeText(json.encodeToString(serializer(), this))
        if (!staged.renameTo(file)) throw IllegalStateException("Could not save the model catalog")
    }

    companion object {
        private const val SOURCE = "https://models.dev/catalog.json"
        private const val REFRESH_INTERVAL_MS = 12L * 60 * 60 * 1000
        private val json = Json { ignoreUnknownKeys = true }

        fun load(file: File): ProviderModelCatalog? = runCatching { json.decodeFromString(serializer(), file.readText()) }.getOrNull()

        suspend fun fetch(names: Set<String>, cached: ProviderModelCatalog?, http: OkHttpClient): ProviderModelCatalog = withContext(Dispatchers.IO) {
            val request = Request.Builder().url(SOURCE).header("Accept", "application/json").apply {
                cached?.etag?.takeIf { cached.covers(names) }?.let { header("If-None-Match", it) }
            }.build()
            http.newBuilder().callTimeout(60, TimeUnit.SECONDS).build().newCall(request).execute().use { response ->
                val bytes = response.body.bytes()
                OxLog.info("providerModelCatalog.fetch", "status" to response.code, "bytes" to bytes.size)
                if (response.code == 304 && cached != null) return@use cached.copy(fetchedAtMs = System.currentTimeMillis())
                if (!response.isSuccessful) throw IllegalStateException("The model catalog returned HTTP ${response.code}")
                val providers = (Json.parseToJsonElement(bytes.decodeToString()) as? JsonObject)?.get("providers") as? JsonObject
                    ?: throw IllegalStateException("The model catalog is malformed")
                val catalogs = names.associateWith { name ->
                    ((providers[name] as? JsonObject)?.get("models") as? JsonObject).orEmpty()
                        .mapNotNull { (id, entry) -> model(id, entry as? JsonObject) }.sortedBy { it.id }
                }
                ProviderModelCatalog(response.header("ETag"), System.currentTimeMillis(), catalogs)
            }
        }

        private fun model(id: String, entry: JsonObject?): CatalogModel? {
            if (entry == null || (entry["tool_call"] as? JsonPrimitive)?.booleanOrNull != true) return null
            val status = (entry["status"] as? JsonPrimitive)?.contentOrNull
            if (status != null && status != "active") return null
            val modalities = entry["modalities"] as? JsonObject
            fun names(key: String) = (modalities?.get(key) as? JsonArray).orEmpty().mapNotNull { (it as? JsonPrimitive)?.contentOrNull }.filter { it in MODALITIES }.toSet()
            val input = names("input")
            val output = names("output")
            val limit = entry["limit"] as? JsonObject
            val context = (limit?.get("context") as? JsonPrimitive)?.intOrNull?.takeIf { it > 0 } ?: return null
            val maxOutput = (limit["output"] as? JsonPrimitive)?.intOrNull?.takeIf { it > 0 } ?: return null
            if ("text" !in input || "text" !in output) return null
            val efforts = (entry["reasoning_options"] as? JsonArray).orEmpty().filterIsInstance<JsonObject>()
                .filter { (it["type"] as? JsonPrimitive)?.contentOrNull == "effort" }
                .flatMap { (it["values"] as? JsonArray).orEmpty() }.mapNotNull { (it as? JsonPrimitive)?.takeIf { value -> value.isString }?.contentOrNull }
            val name = (entry["name"] as? JsonPrimitive)?.contentOrNull?.ifEmpty { null } ?: id
            return CatalogModel(id, name, minOf(maxOutput, context), context, efforts, input, output)
        }

        private val MODALITIES = setOf("text", "image", "pdf", "audio", "video")
    }
}

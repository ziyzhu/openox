package ai.openox.ox.runtime.agent.connection

import ai.openox.ox.diagnostics.OxLog
import java.io.File
import java.net.URI
import java.util.concurrent.ConcurrentHashMap
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.coroutineScope
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.intOrNull
import okhttp3.OkHttpClient

@Serializable
data class RemoteAgent(val name: String, val endpoint: String, val model: AgentModelReference? = null)

/** The Profile's remote agents (.ox/remote-agents.json, format 1), as iOS RemoteAgentConfiguration. */
@Serializable
data class RemoteAgentConfiguration(val format: Int = 1, val agents: List<RemoteAgent> = emptyList(), val defaultEndpoint: String? = null) {
    fun validated(): RemoteAgentConfiguration {
        if (format != 1 || agents.size > 20) throw IllegalStateException("Agent configuration needs format 1 and at most 20 agents")
        val normalized = agents.map { agent ->
            val name = agent.name.trim()
            if (name.isEmpty() || name.length > 100) throw IllegalStateException("Each agent needs a name of 1–100 characters")
            val endpoint = RemoteAgentDirectory.endpoint(agent.endpoint)
                ?: throw IllegalStateException("Agent $name has an invalid address; use a Tailscale name such as my-mac.tailnet.ts.net or a ws:// or wss:// URL")
            RemoteAgent(name, endpoint, agent.model)
        }
        if (normalized.map { it.name.lowercase() }.toSet().size != normalized.size || normalized.map { it.endpoint }.toSet().size != normalized.size) {
            throw IllegalStateException("Agent names and addresses must be unique")
        }
        val default = defaultEndpoint?.let { endpoint ->
            RemoteAgentDirectory.endpoint(endpoint)?.takeIf { value -> normalized.any { it.endpoint == value } }
                ?: throw IllegalStateException("defaultEndpoint must be the address of a listed agent, or null for this device")
        }
        return copy(agents = normalized, defaultEndpoint = default)
    }
}

data class RemoteAgentModel(val reference: AgentModelReference, val name: String, val reasoning: Boolean, val thinkingLevels: List<String>, val contextWindow: Int? = null)

sealed interface RemoteAgentStatus {
    data object Checking : RemoteAgentStatus
    data class Online(val implementation: String, val version: String, val machine: String, val cwd: String?) : RemoteAgentStatus
    data class Offline(val error: String) : RemoteAgentStatus
}

/** Configured remote agents, their clients, status and models, as iOS RemoteAgentDirectory. */
class RemoteAgentDirectory(private val file: File, private val http: OkHttpClient) {
    private val json = Json { ignoreUnknownKeys = true; prettyPrint = true; encodeDefaults = true; explicitNulls = false }
    private val clients = ConcurrentHashMap<String, RemoteAgentClient>()
    val statuses = ConcurrentHashMap<String, RemoteAgentStatus>()
    val models = ConcurrentHashMap<String, List<RemoteAgentModel>>()
    private val defaultModels = ConcurrentHashMap<String, AgentModelReference>()

    @Volatile var configuration: RemoteAgentConfiguration = load()
        private set

    val agents: List<RemoteAgent> get() = configuration.agents

    private fun load(): RemoteAgentConfiguration = runCatching {
        if (!file.exists()) RemoteAgentConfiguration() else json.decodeFromString(RemoteAgentConfiguration.serializer(), file.readText()).also {
            if (it.format != 1) throw IllegalStateException("Remote agent configuration")
        }
    }.getOrElse {
        OxLog.error("remoteAgentConfiguration.load.failed", it)
        RemoteAgentConfiguration()
    }

    private fun save(next: RemoteAgentConfiguration) {
        file.parentFile?.mkdirs()
        val temporary = File(file.parentFile, ".${file.name}.tmp")
        temporary.writeText(json.encodeToString(RemoteAgentConfiguration.serializer(), next))
        if (!temporary.renameTo(file)) throw IllegalStateException("Could not save agent configuration")
        configuration = next
    }

    /** Replaces the whole configuration from app/agents.json, as iOS RemoteAgentDirectory.replace. */
    fun replace(next: RemoteAgentConfiguration) {
        val kept = next.agents.map { it.endpoint }.toSet()
        configuration.agents.map { it.endpoint }.filter { it !in kept }.forEach(::forget)
        save(next)
        OxLog.info("remoteAgentDirectory.replace", "count" to next.agents.size, "default" to (next.defaultEndpoint ?: "local"))
    }

    fun reloadConfiguration() {
        val next = load()
        if (next == configuration) return
        val kept = next.agents.map { it.endpoint }.toSet()
        configuration.agents.map { it.endpoint }.filter { it !in kept }.forEach(::forget)
        configuration = next
        OxLog.info("remoteAgentDirectory.profile", "count" to next.agents.size)
    }

    fun agent(endpoint: String): RemoteAgent? = configuration.agents.firstOrNull { it.endpoint == endpoint }

    fun agentNamed(name: String): RemoteAgent? = configuration.agents.firstOrNull { it.name.equals(name.trim(), ignoreCase = true) }

    fun client(endpoint: String): RemoteAgentClient = clients.getOrPut(endpoint) {
        RemoteAgentClient(endpoint, http).apply {
            onDisconnect = { reason -> if (statuses[endpoint] is RemoteAgentStatus.Online) statuses[endpoint] = RemoteAgentStatus.Offline(reason) }
        }
    }

    fun add(name: String, endpoint: String): RemoteAgent {
        val agent = RemoteAgent(name.trim(), endpoint)
        save(configuration.copy(agents = configuration.agents.filter { it.endpoint != endpoint } + agent).validated())
        OxLog.info("remoteAgentDirectory.add", "endpoint" to endpoint, "count" to configuration.agents.size)
        return agent
    }

    fun remove(endpoint: String) {
        val next = configuration.copy(agents = configuration.agents.filter { it.endpoint != endpoint }, defaultEndpoint = configuration.defaultEndpoint?.takeIf { it != endpoint })
        save(next)
        forget(endpoint)
        OxLog.info("remoteAgentDirectory.remove", "endpoint" to endpoint, "count" to next.agents.size)
    }

    fun setDefault(endpoint: String?) {
        save(configuration.copy(defaultEndpoint = endpoint))
        OxLog.info("remoteAgentDirectory.default", "endpoint" to (endpoint ?: "local"))
    }

    fun setDefaultModel(model: AgentModelReference?, endpoint: String) {
        if (agent(endpoint) == null) return
        save(configuration.copy(agents = configuration.agents.map { if (it.endpoint == endpoint) it.copy(model = model) else it }))
        OxLog.info("remoteAgentDirectory.defaultModel", "endpoint" to endpoint, "model" to (model?.let { "${it.provider}/${it.id}" } ?: "agent"))
    }

    fun machine(endpoint: String): String? = (statuses[endpoint] as? RemoteAgentStatus.Online)?.machine

    fun cwd(endpoint: String): String? = (statuses[endpoint] as? RemoteAgentStatus.Online)?.cwd

    fun modelName(reference: AgentModelReference?, endpoint: String): String? {
        val wanted = reference ?: defaultModels[endpoint] ?: return null
        return models[endpoint]?.firstOrNull { it.reference == wanted }?.name ?: wanted.id
    }

    fun model(reference: AgentModelReference?, endpoint: String): RemoteAgentModel? {
        val wanted = reference ?: defaultModels[endpoint] ?: return null
        return models[endpoint]?.firstOrNull { it.reference == wanted }
    }

    fun newConversationModel(endpoint: String): AgentModelReference? = agent(endpoint)?.model ?: defaultModels[endpoint]

    private fun forget(endpoint: String) {
        clients.remove(endpoint)?.drop("The agent was removed")
        statuses.remove(endpoint)
        models.remove(endpoint)
        defaultModels.remove(endpoint)
    }

    suspend fun refreshAll() = coroutineScope { configuration.agents.map { async { refresh(it.endpoint) } }.awaitAll() }

    suspend fun refresh(endpoint: String) {
        statuses[endpoint] = RemoteAgentStatus.Checking
        val client = client(endpoint)
        try {
            val description = client.call("agent.describe", timeoutMs = 5_000) as? JsonObject ?: JsonObject(emptyMap())
            val implementation = description["implementation"] as? JsonObject
            statuses[endpoint] = RemoteAgentStatus.Online(
                implementation?.text("name") ?: "agent", implementation?.text("version").orEmpty(),
                description.text("machine") ?: runCatching { URI(endpoint).host }.getOrNull().orEmpty(), description.text("cwd"),
            )
            val listing = client.call("models.list", timeoutMs = 30_000) as? JsonObject ?: JsonObject(emptyMap())
            models[endpoint] = (listing["models"] as? JsonArray).orEmpty().mapNotNull { model(it as? JsonObject) }
            (listing["current"] as? JsonObject)?.let(::reference)?.let { defaultModels[endpoint] = it } ?: defaultModels.remove(endpoint)
            OxLog.info("remoteAgentDirectory.refresh", "endpoint" to endpoint, "online" to true, "models" to models[endpoint]?.size)
        } catch (error: Exception) {
            if (error is kotlinx.coroutines.CancellationException) throw error
            statuses[endpoint] = RemoteAgentStatus.Offline(error.message ?: "The agent is unavailable")
            OxLog.info("remoteAgentDirectory.refresh", error, "endpoint" to endpoint, "online" to false)
        }
    }

    fun displayName(endpoint: String): String = agent(endpoint)?.name ?: runCatching { URI(endpoint).host }.getOrNull()?.let { host ->
        if (host.endsWith(".ts.net")) host.substringBefore('.') else host
    } ?: endpoint

    private fun JsonObject.text(key: String) = (this[key] as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull

    private fun reference(fields: JsonObject?): AgentModelReference? {
        val provider = fields?.text("provider") ?: return null
        return AgentModelReference(provider, fields.text("id") ?: return null)
    }

    private fun model(fields: JsonObject?): RemoteAgentModel? {
        val reference = reference(fields) ?: return null
        val reasoning = (fields?.get("reasoning") as? JsonPrimitive)?.booleanOrNull ?: false
        val levels = (fields?.get("thinkingLevels") as? JsonArray)?.mapNotNull { (it as? JsonPrimitive)?.contentOrNull }
        return RemoteAgentModel(
            reference, fields?.text("name") ?: reference.id, reasoning,
            levels ?: if (reasoning) listOf("off", "minimal", "low", "medium", "high") else listOf("off"),
            (fields?.get("contextWindow") as? JsonPrimitive)?.intOrNull,
        )
    }

    companion object {
        const val DEFAULT_PORT = 9878
        private val stateJson = Json { ignoreUnknownKeys = true }

        /** The named default agent saved in a Profile's state, as iOS RemoteAgentConfiguration.defaultAgentName. */
        fun defaultAgentName(stateRoot: File): String? {
            val file = File(stateRoot, "remote-agents.json").takeIf { it.isFile } ?: return null
            val configuration = runCatching { stateJson.decodeFromString(RemoteAgentConfiguration.serializer(), file.readText()) }.getOrNull() ?: return null
            return configuration.defaultEndpoint?.let { endpoint -> configuration.agents.firstOrNull { it.endpoint == endpoint }?.name }
        }

        /** Normalizes a Tailscale name or ws/wss URL, as iOS RemoteAgentDirectory.endpoint(from:). */
        fun endpoint(input: String): String? {
            val trimmed = input.trim()
            if (trimmed.isEmpty()) return null
            val bare = !trimmed.contains("://")
            val text = if (bare) "${if (trimmed.endsWith(".ts.net") || trimmed.contains(".ts.net:")) "wss" else "ws"}://$trimmed" else trimmed
            val uri = runCatching { URI(text) }.getOrNull() ?: return null
            val scheme = uri.scheme?.lowercase() ?: return null
            val host = uri.host?.lowercase()?.takeIf { it.isNotEmpty() } ?: return null
            if (scheme !in setOf("ws", "wss")) return null
            val tailnet = host.endsWith(".ts.net")
            val finalScheme = if (tailnet) "wss" else scheme
            val port = if (uri.port == -1 && (scheme == "ws" || tailnet)) DEFAULT_PORT else uri.port
            val path = uri.rawPath?.takeIf { it != "/" }.orEmpty()
            return "$finalScheme://$host${if (port == -1) "" else ":$port"}$path${uri.rawQuery?.let { "?$it" }.orEmpty()}"
        }
    }
}

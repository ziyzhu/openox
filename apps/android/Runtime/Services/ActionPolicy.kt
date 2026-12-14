package ai.openox.ox.runtime.services

import ai.openox.ox.diagnostics.OxLog
import java.io.File
import java.nio.file.Files
import java.nio.file.StandardCopyOption
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonObject

enum class ActionPolicy(val raw: String) {
    Ask("ask"), Allow("allow"), Block("block");

    companion object {
        fun of(raw: String?): ActionPolicy? = entries.firstOrNull { it.raw == raw }
    }
}

/** The Profile's policy.json, in the same format iOS reads and writes. */
data class ActionPolicyConfiguration(
    val format: Int = CURRENT_FORMAT,
    val defaultPolicy: ActionPolicy? = null,
    val sources: Map<String, ActionPolicy> = emptyMap(),
    val actions: Map<String, ActionPolicy> = emptyMap(),
) {
    fun validate() {
        if (format != CURRENT_FORMAT) throw IllegalStateException("Action policies use an unsupported format")
    }

    enum class Origin(val raw: String) { Action("action"), Source("source"), Default("default"), ActionDefault("actionDefault") }

    fun policy(action: String, actionDefault: ActionPolicy): ActionPolicy = resolve(action, actionDefault).first

    fun resolve(action: String, actionDefault: ActionPolicy): Pair<ActionPolicy, Origin> {
        actions[action]?.let { return it to Origin.Action }
        val inherited = sources[sourceId(action)]?.let { it to Origin.Source } ?: defaultPolicy?.let { it to Origin.Default }
        if (inherited == null || (inherited.first == ActionPolicy.Allow && actionDefault != ActionPolicy.Allow)) return actionDefault to Origin.ActionDefault
        return inherited
    }

    fun save(file: File) {
        validate()
        val json = buildJsonObject {
            putJsonObject("actions") { actions.toSortedMap().forEach { (key, value) -> put(key, value.raw) } }
            defaultPolicy?.let { put("defaultPolicy", it.raw) }
            put("format", format)
            putJsonObject("sources") { sources.toSortedMap().forEach { (key, value) -> put(key, value.raw) } }
        }
        file.parentFile?.mkdirs()
        val staged = File(file.parentFile, ".${file.name}.tmp")
        staged.writeText(PRETTY.encodeToString(JsonObject.serializer(), json))
        Files.move(staged.toPath(), file.toPath(), StandardCopyOption.REPLACE_EXISTING, StandardCopyOption.ATOMIC_MOVE)
    }

    companion object {
        const val CURRENT_FORMAT = 2
        private val PRETTY = Json { prettyPrint = true }

        fun load(file: File): ActionPolicyConfiguration {
            if (!file.isFile) return ActionPolicyConfiguration()
            val root = Json.parseToJsonElement(file.readText()) as? JsonObject ?: throw IllegalStateException("Action policies are invalid")
            fun policies(key: String) = (root[key] as? JsonObject).orEmpty().mapNotNull { (name, value) ->
                ActionPolicy.of((value as? JsonPrimitive)?.contentOrNull)?.let { name to it }
            }.toMap()
            return ActionPolicyConfiguration(
                format = (root["format"] as? JsonPrimitive)?.intOrNull ?: 0,
                defaultPolicy = ActionPolicy.of((root["defaultPolicy"] as? JsonPrimitive)?.contentOrNull),
                sources = policies("sources"),
                actions = policies("actions"),
            ).also { it.validate() }
        }

        fun sourceId(action: String): String {
            val attach = "ox.service.attach:"
            if (action.startsWith(attach)) return action.removePrefix(attach)
            if (action.startsWith("ox.")) return "ox"
            val separator = action.lastIndexOf(':').takeIf { it >= 0 } ?: return "ox"
            val namespace = action.substring(0, separator)
            listOf("web:", "api:", "mcp:").forEach { prefix -> if (namespace.startsWith(prefix)) return namespace.removePrefix(prefix) }
            return namespace
        }
    }
}

/** Loads and updates policy.json the way iOS ServiceManager does, refusing to overwrite external changes. */
class ActionPolicies(private val file: File) {
    @Volatile
    var current: ActionPolicyConfiguration = load()
        private set

    private fun load(): ActionPolicyConfiguration = try {
        ActionPolicyConfiguration.load(file)
    } catch (error: Exception) {
        OxLog.error("actionPolicies.unavailable", error)
        ActionPolicyConfiguration(defaultPolicy = ActionPolicy.Ask)
    }

    fun reload() {
        current = load()
    }

    @Synchronized
    fun update(change: (ActionPolicyConfiguration) -> ActionPolicyConfiguration): Boolean = try {
        if (ActionPolicyConfiguration.load(file) != current) throw IllegalStateException("Action policies changed externally")
        val next = change(current)
        next.save(file)
        current = next
        true
    } catch (error: Exception) {
        OxLog.error("actionPolicies.save.failed", error)
        reload()
        false
    }

    fun policy(action: String, actionDefault: ActionPolicy): ActionPolicy = current.policy(action, actionDefault)

    fun setDefaultPolicy(policy: ActionPolicy?): Boolean {
        if (current.defaultPolicy == policy) return true
        return update { it.copy(defaultPolicy = policy) }.also { if (it) OxLog.info("actionPolicy.default", "policy" to (policy?.raw ?: "automatic")) }
    }

    fun setSourcePolicy(policy: ActionPolicy?, source: String): Boolean {
        if (current.sources[source] == policy) return true
        return update { config -> config.copy(sources = if (policy == null) config.sources - source else config.sources + (source to policy)) }
            .also { if (it) OxLog.info("actionPolicy.source", "source" to source, "policy" to (policy?.raw ?: "inherited")) }
    }

    fun setPolicy(policy: ActionPolicy?, action: String): Boolean {
        if (current.actions[action] == policy) return true
        return update { config -> config.copy(actions = if (policy == null) config.actions - action else config.actions + (action to policy)) }
            .also { if (it) OxLog.info("actionPolicy.set", "action" to action, "policy" to (policy?.raw ?: "inherited")) }
    }
}

package ai.openox.ox.runtime.files

import ai.openox.ox.BuildConfig
import ai.openox.ox.diagnostics.LogFile
import ai.openox.ox.diagnostics.LogQuery
import ai.openox.ox.platform.models.AppLocale
import ai.openox.ox.platform.models.AppRegion
import ai.openox.ox.platform.models.AppSettings
import ai.openox.ox.platform.models.ConnectionSettings
import ai.openox.ox.platform.models.L10n
import ai.openox.ox.runtime.LocalHost
import ai.openox.ox.runtime.agent.connection.RemoteAgentConfiguration
import ai.openox.ox.runtime.agent.connection.RemoteAgentStatus
import ai.openox.ox.runtime.conversations.requireApproval
import ai.openox.ox.runtime.modelproviders.ProviderCatalog
import ai.openox.ox.runtime.modelproviders.ProviderDocuments
import ai.openox.ox.runtime.profile.ProfileIO
import ai.openox.ox.runtime.services.ActionPolicyConfiguration
import ai.openox.ox.runtime.services.ServicePreferences
import ai.openox.ox.runtime.services.repository.Repository
import ai.openox.ox.runtime.vm.Actions
import ai.openox.ox.runtime.vm.OxFunctionError
import java.io.File
import java.net.URLDecoder
import java.net.URLEncoder
import java.util.concurrent.ConcurrentHashMap
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.addJsonObject
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonArray
import kotlinx.serialization.json.putJsonObject

/**
 * The read-mostly `app/` mount, as iOS Conversation.appFileBackend: settings, providers, services and agents are
 * editable JSON documents behind Action approvals; policy, status, logs and per-Action policy views are read-only.
 */
internal class AppFiles(private val host: LocalHost) {
    private val revisions = ConcurrentHashMap<String, String>()

    suspend fun perform(conversation: Int, operation: String, path: String, params: JsonObject, requestedOperation: String, requestedPath: String): JsonElement {
        if (!(path == ROOT || path.startsWith("$ROOT/")) || path.split('/').any { it == "." || it == ".." }) {
            throw IllegalStateException("The app mount is unavailable or its path is invalid")
        }
        val directory = path == ROOT || path == ACTIONS
        val action = actionOf(path)
        if (!directory && path.removePrefix("$ROOT/") !in FILES && action == null) return error("not_found", "App file not found")
        val value: JsonElement = when (operation) {
            "info" -> info(path, directory)
            "list" -> {
                if (!directory) throw IllegalStateException("Not an app directory: $path")
                if (path == ROOT) buildJsonArray {
                    FILES.forEach { add(info("$ROOT/$it")) }
                    add(info(ACTIONS, directory = true))
                } else {
                    val actions = (Actions.builtIn + host.actionPolicies.current.actions.keys).toSortedSet()
                    if (actions.size > 1_000) throw IllegalStateException("Action inventory exceeds the listing limit; read an exact encoded action path")
                    buildJsonArray { actions.forEach { add(info("$ACTIONS/${filename(it)}")) } }
                }
            }
            "read" -> {
                if (directory) throw IllegalStateException("Cannot read an app directory")
                if (path == LOGS && requestedPath != path) throw IllegalStateException("Read or search app/logs.jsonl explicitly; Profile logs are excluded from directory searches")
                val text = text(conversation, path, action)
                if (text.toByteArray().size > MAX_READ) throw IllegalStateException("App file exceeds the read safety limit")
                if (path in EDITABLE && requestedOperation == "read") revisions["$conversation:$path"] = text
                buildJsonObject {
                    put("text", text)
                    put("truncated", false)
                    put("unsupported", JsonNull)
                }
            }
            "write" -> {
                if (requestedOperation !in setOf("write", "edit") || path !in EDITABLE) {
                    throw OxFunctionError("permission_denied", "This app file is read-only. Inspect its current contents; use trusted Settings controls for protected preferences. Do not bypass file permissions.")
                }
                val content = (params["content"] as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull
                    ?: throw OxFunctionError("invalid_argument", "App configuration requires UTF-8 JSON content. Use the read tool, then the edit tool with valid JSON. Binary configuration writes are unsupported.")
                val expected = (params["expected"] as? JsonPrimitive)?.contentOrNull ?: revisions["$conversation:$path"]
                    ?: throw IllegalStateException("Read the app file before replacing it; prefer the edit tool")
                write(conversation, path, content, expected)
                revisions.remove("$conversation:$path")
                JsonNull
            }
            else -> throw IllegalStateException("App files do not support deletion, directory creation, moves, copies, or activation")
        }
        return buildJsonObject { put("value", value) }
    }

    private fun info(path: String, directory: Boolean = false) = buildJsonObject {
        put("path", path)
        put("name", path.substringAfterLast('/'))
        put("kind", if (directory) "directory" else "file")
        put("size", 0)
        put("mtimeMs", 0)
    }

    private fun error(code: String, message: String) = buildJsonObject {
        putJsonObject("error") {
            put("code", code)
            put("message", message)
        }
    }

    private fun actionOf(path: String): String? {
        if (!path.startsWith("$ACTIONS/")) return null
        val name = path.removePrefix("$ACTIONS/")
        val action = name.takeIf { it.endsWith(".json") }?.removeSuffix(".json")?.let { runCatching { URLDecoder.decode(it, "UTF-8") }.getOrNull() }
        if (action.isNullOrEmpty() || action.length > 500 || filename(action) != name) throw IllegalStateException("Use app/actions/<encodeURIComponent(action)>.json for an exact Action")
        return action
    }

    private suspend fun text(conversation: Int, path: String, action: String? = null): String {
        val purpose = "Read app configuration"
        if (action != null) {
            host.requireApproval(conversation, Actions.appActionPolicies, purpose = purpose)
            return pretty(policyView(action))
        }
        return when (path) {
            "$ROOT/settings.json" -> {
                host.requireApproval(conversation, Actions.appLanguage, purpose = purpose)
                pretty(STORAGE.encodeToJsonElement(AppSettings.serializer(), settings()))
            }
            "$ROOT/policy.json" -> {
                host.requireApproval(conversation, Actions.appActionPolicies, purpose = purpose)
                pretty(policyDocument(host.actionPolicies.current))
            }
            "$ROOT/providers.json" -> {
                host.requireApproval(conversation, Actions.providerList, purpose = purpose)
                pretty(ProviderDocuments.pretty.encodeToJsonElement(ProviderCatalog.serializer(), host.providers.savedCatalog))
            }
            "$ROOT/services.json" -> pretty(STORAGE.encodeToJsonElement(ServicePreferences.serializer(), servicePreferences()))
            "$ROOT/agents.json" -> {
                host.requireApproval(conversation, Actions.appAgents, purpose = purpose)
                pretty(STORAGE.encodeToJsonElement(RemoteAgentConfiguration.serializer(), host.remoteAgents.configuration))
            }
            "$ROOT/status.json" -> {
                host.requireApproval(conversation, Actions.appInfo, purpose = purpose)
                host.remoteAgents.refreshAll()
                pretty(status())
            }
            LOGS -> {
                host.requireApproval(conversation, Actions.appLogs, purpose = "Read Profile diagnostic logs")
                logs()
            }
            else -> throw IllegalStateException("App file not found")
        }
    }

    private suspend fun write(conversation: Int, path: String, content: String, expected: String) {
        val fields = runCatching { Json.parseToJsonElement(content) as JsonObject }.getOrNull()
        if (content.toByteArray().size > MAX_WRITE || fields == null) throw IllegalStateException("App configuration must be a bounded JSON object")
        if (text(conversation, path) != expected) throw OxFunctionError("file_changed", "App configuration changed after reading. Read the file again and rebuild the edit from its current contents.")
        when (path) {
            "$ROOT/settings.json" -> {
                if (fields.keys != setOf("format", "language")) throw IllegalStateException("Unsupported app settings fields")
                val next = STORAGE.decodeFromString(AppSettings.serializer(), content).also { it.validate() }
                val language = AppLocale.Language.entries.firstOrNull { it.raw == next.language } ?: throw IllegalStateException("Unsupported language")
                host.requireApproval(conversation, Actions.appSetLanguage, buildJsonObject { put("selection", next.language) }, purpose = "Change Ox language")
                AppLocale.get(host.application).setLanguage(language)
            }
            "$ROOT/providers.json" -> {
                if (!setOf("format", "providers", "defaultModel").containsAll(fields.keys)) throw IllegalStateException("Unsupported provider configuration fields")
                (fields["defaultModel"] as? JsonObject)?.let { selection ->
                    if (!setOf("providerID", "modelID", "reasoningEffort").containsAll(selection.keys)) throw IllegalStateException("Unsupported default-model fields")
                }
                val next = ProviderDocuments.lenient.decodeFromString(ProviderCatalog.serializer(), content).also { it.validate() }
                val current = host.providers.savedCatalog
                if (next.defaultModel != current.defaultModel && next.providers != current.providers) throw IllegalStateException("Edit provider definitions and the default model in separate writes")
                val removed = current.providers.filter { old -> next.providers.none { it["id"] == old["id"] } }
                val changed = next.providers.filter { it !in current.providers }
                if (removed.isNotEmpty()) host.requireApproval(conversation, Actions.providerDelete, buildJsonObject { putJsonArray("providers") { removed.forEach { add(it["id"] ?: JsonNull) } } }, purpose = "Remove provider definitions")
                if (changed.isNotEmpty()) host.requireApproval(conversation, Actions.providerSave, buildJsonObject { put("providers", JsonArray(changed)) }, purpose = "Update provider definitions")
                if (next.defaultModel != current.defaultModel) host.requireApproval(conversation, Actions.appSetDefaultModel, purpose = "Change default model")
                host.providers.replaceCatalog(next, current)
            }
            "$ROOT/services.json" -> {
                if (fields.keys != setOf("format", "names")) throw IllegalStateException("Unsupported service preference fields")
                val next = STORAGE.decodeFromString(ServicePreferences.serializer(), content).also { it.validate() }
                val known = host.serviceCatalog.entries().map { it.domain }.toSet()
                if (!known.containsAll(next.names.keys - servicePreferences().names.keys)) throw IllegalStateException("New service preferences must refer to existing services")
                host.serviceCatalog.replacePreferences(next)
            }
            "$ROOT/agents.json" -> {
                if (!setOf("format", "agents", "defaultEndpoint").containsAll(fields.keys)) throw IllegalStateException("Unsupported agent configuration fields")
                val next = STORAGE.decodeFromString(RemoteAgentConfiguration.serializer(), content).validated()
                val current = host.remoteAgents.configuration
                if (next == current) return
                val added = next.agents.filter { agent -> current.agents.none { it.endpoint == agent.endpoint && it.name == agent.name } }
                val removed = current.agents.filter { agent -> next.agents.none { it.endpoint == agent.endpoint && it.name == agent.name } }
                val defaultName = next.defaultEndpoint?.let { endpoint -> next.agents.firstOrNull { it.endpoint == endpoint }?.name ?: endpoint } ?: LOCAL_AGENT
                val summary = added.map { L10n.string("Add %@ at %@").replaceFirst("%@", it.name).replaceFirst("%@", it.endpoint) } +
                    removed.map { L10n.string("Remove %@").replace("%@", it.name) } +
                    listOfNotNull(L10n.string("Default: %@").replace("%@", defaultName).takeIf { next.defaultEndpoint != current.defaultEndpoint })
                host.requireApproval(conversation, Actions.appSetAgents, buildJsonObject {
                    putJsonArray("added") { added.forEach { add(JsonPrimitive("${it.name} — ${it.endpoint}")) } }
                    putJsonArray("removed") { removed.forEach { add(JsonPrimitive("${it.name} — ${it.endpoint}")) } }
                    put("default", defaultName)
                }, purpose = summary.ifEmpty { listOf(L10n.string("Rename agents")) }.joinToString("\n"))
                host.remoteAgents.replace(next)
            }
            else -> throw IllegalStateException("App file is read-only")
        }
    }

    private fun settings(): AppSettings = runCatching { AppSettings.load(ai.openox.ox.runtime.storage.AppStoragePaths(host.application).settings) }.getOrDefault(AppSettings())

    private fun servicePreferences(): ServicePreferences = runCatching { ServicePreferences.load(File(host.activeProfile.stateRoot, "services.json")) }.getOrDefault(ServicePreferences())

    private fun policyDocument(configuration: ActionPolicyConfiguration) = buildJsonObject {
        putJsonObject("actions") { configuration.actions.toSortedMap().forEach { (key, value) -> put(key, value.raw) } }
        configuration.defaultPolicy?.let { put("defaultPolicy", it.raw) }
        put("format", configuration.format)
        putJsonObject("sources") { configuration.sources.toSortedMap().forEach { (key, value) -> put(key, value.raw) } }
    }

    /** One Action's effective policy and where it comes from, as iOS AppActionPolicyQuery.read. */
    private fun policyView(action: String): JsonObject {
        val configuration = host.actionPolicies.current
        val source = ActionPolicyConfiguration.sourceId(action)
        return buildJsonObject {
            put("defaultPolicy", configuration.defaultPolicy?.raw)
            putJsonObject("resolved") {
                put("action", action)
                put("source", source)
                put("policy", configuration.policy(action, Actions.defaultPolicy(action)).raw)
                put("inheritedFrom", when {
                    configuration.actions[action] != null -> "action"
                    configuration.sources[source] != null -> "source"
                    configuration.defaultPolicy != null -> "default"
                    else -> "actionDefault"
                })
            }
            putJsonArray("overrides") {
                configuration.sources[source]?.let { policy ->
                    addJsonObject {
                        put("scope", "source")
                        put("id", source)
                        put("source", source)
                        put("policy", policy.raw)
                    }
                }
                configuration.actions[action]?.let { policy ->
                    addJsonObject {
                        put("scope", "action")
                        put("id", action)
                        put("source", source)
                        put("policy", policy.raw)
                    }
                }
            }
            put("truncated", false)
        }
    }

    private suspend fun status(): JsonObject {
        val profiles = ProfileIO.profiles(ai.openox.ox.runtime.storage.AppStoragePaths(host.application))
        val repository = host.repository.monoRepository()
        val default = host.providers.defaultModel
        return buildJsonObject {
            putJsonArray("agents") {
                host.remoteAgents.agents.forEach { agent ->
                    addJsonObject {
                        put("name", agent.name)
                        put("address", agent.endpoint)
                        put("default", host.remoteAgents.configuration.defaultEndpoint == agent.endpoint)
                        put("models", host.remoteAgents.models[agent.endpoint]?.size ?: 0)
                        when (val status = host.remoteAgents.statuses[agent.endpoint]) {
                            is RemoteAgentStatus.Online -> {
                                put("status", "online")
                                put("agent", "${status.implementation} ${status.version}")
                                put("machine", status.machine)
                                status.cwd?.let { put("cwd", it) }
                            }
                            is RemoteAgentStatus.Offline -> {
                                put("status", "offline")
                                put("error", status.error.take(200))
                            }
                            else -> put("status", "checking")
                        }
                    }
                }
            }
            putJsonObject("app") {
                put("name", "Ox")
                put("version", BuildConfig.VERSION_NAME)
                put("build", BuildConfig.VERSION_CODE.toString())
                put("region", AppRegion.get(host.application).region.value)
            }
            putJsonObject("profiles") {
                putJsonArray("profiles") {
                    profiles.take(100).forEach { profile ->
                        addJsonObject {
                            put("name", profile.name)
                            put("storage", profile.location.label)
                            put("active", profile.id == host.activeProfile.id)
                        }
                    }
                }
                put("truncated", profiles.size > 100)
            }
            putJsonObject("notifications") {
                put("status", if (androidx.core.app.NotificationManagerCompat.from(host.application).areNotificationsEnabled()) "granted" else "denied")
            }
            putJsonObject("language") {
                val locale = AppLocale.get(host.application)
                put("selection", locale.language.raw)
                put("locale", locale.locale.toLanguageTag())
            }
            putJsonObject("defaultModel") {
                put("configured", default != null)
                default?.let { (provider, model) ->
                    putJsonObject("provider") { put("id", provider); put("name", host.providers.entry(provider)?.definition?.name ?: provider) }
                    putJsonObject("model") { put("id", model); put("name", host.providers.entry(provider)?.definition?.models?.firstOrNull { it.id == model }?.name ?: model) }
                }
            }
            putJsonObject("repositories") {
                putJsonArray("repositories") {
                    repository.repositories.take(50).forEach { descriptor ->
                        addJsonObject {
                            put("id", descriptor.id)
                            put("path", "repositories/${descriptor.id}")
                            put("name", descriptor.name)
                            put("provenance", descriptor.provenance.raw)
                            put("enabled", descriptor.isEnabled)
                            put("state", if (descriptor.state is Repository.State.Failed) "failed" else "ready")
                            put("serviceCount", descriptor.services.size)
                            put("skillCount", descriptor.skills.size)
                            putJsonArray("disabledServices") { descriptor.services.filter { !it.isEnabled }.forEach { add(JsonPrimitive(it.runtimeID)) } }
                        }
                    }
                }
                put("truncated", repository.repositories.size > 50)
            }
            putJsonObject("connections") {
                put("allowConnections", runCatching { ConnectionSettings.load(ConnectionSettings.file(host.activeProfile.stateRoot)).allowConnections }.getOrDefault(false))
            }
        }
    }

    private fun logs(): String {
        val builder = StringBuilder()
        var cursor: String? = null
        do {
            val page = LogFile.page(2_000, cursor, LogQuery(null, null, null, null))
            page.entries.forEach { entry ->
                val message = entry.message.take(2_048)
                builder.append(buildJsonObject {
                    put("timestamp", entry.date.toString())
                    put("level", entry.level.label)
                    put("category", entry.category)
                    put("message", message)
                    put("truncated", entry.message.length > 2_048)
                }.toString()).append('\n')
                if (builder.length > MAX_READ) throw IllegalStateException("Diagnostic view exceeds its safety limit")
            }
            cursor = page.nextCursor
        } while (cursor != null)
        return builder.toString()
    }

    private fun pretty(value: JsonElement): String = PRETTY.encodeToString(JsonElement.serializer(), sorted(value)) + "\n"

    private fun sorted(value: JsonElement): JsonElement = when (value) {
        is JsonObject -> JsonObject(value.toSortedMap().mapValues { sorted(it.value) })
        is JsonArray -> JsonArray(value.map(::sorted))
        else -> value
    }

    companion object {
        const val ROOT = "app"
        private const val ACTIONS = "app/actions"
        private const val LOGS = "app/logs.jsonl"
        private const val LOCAL_AGENT = "This device"
        private const val MAX_READ = 32 * 1024 * 1024
        private const val MAX_WRITE = 200 * 1024
        val FILES = listOf("settings.json", "providers.json", "services.json", "agents.json", "policy.json", "status.json", "logs.jsonl")
        private val EDITABLE = setOf("app/settings.json", "app/providers.json", "app/services.json", "app/agents.json")
        private val PRETTY = Json { prettyPrint = true; prettyPrintIndent = "  " }
        private val STORAGE = Json { ignoreUnknownKeys = true; encodeDefaults = true; explicitNulls = false }

        private fun filename(action: String) = URLEncoder.encode(action, "UTF-8").replace("+", "%20").replace("%21", "!").replace("%27", "'")
            .replace("%28", "(").replace("%29", ")").replace("%7E", "~") + ".json"
    }
}

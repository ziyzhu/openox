package ai.openox.ox.runtime.services

import java.security.MessageDigest
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.put

class ServiceDefinition(val domain: String, val manifest: JsonObject, val source: String, val repository: String, val provenance: String = if (repository == "local") "local" else "bundled") {
    val name: String get() = manifest.string("name") ?: domain
    val description: String? get() = manifest.string("description")
    val revision: String = MessageDigest.getInstance("SHA-256").digest(source.toByteArray()).take(8).joinToString("") { "%02x".format(it) }
    val actions: List<JsonObject> = (manifest["actions"] as? JsonArray).orEmpty().filterIsInstance<JsonObject>()
    val sessions: Boolean = action(LIST_SESSIONS) != null && action(LOGIN) != null
    val standard: List<String> by lazy { standardActionIds() }

    /** Whether the website exposes the standard conversation action, as iOS supportsConversation. */
    val supportsConversation: Boolean get() = action(ai.openox.ox.runtime.services.web.WebConversationContract.ACTION_ID) != null

    /**
     * Standard action IDs as iOS standardServiceActions: sessions need both listSessions and login; listModels and
     * conversation must match the shared contracts exactly after normalization.
     */
    private fun standardActionIds(): List<String> {
        val contracts = ai.openox.ox.runtime.services.web.ModelServiceContract.standardWebActions
        val definitions = (manifest["\$defs"] as? JsonObject).orEmpty()
        if (contracts.isEmpty()) return STANDARD.filter { id -> action(id) != null && (id == SEARCH || sessions) }
        return contracts.mapNotNull { expected ->
            val id = expected.string("id") ?: return@mapNotNull null
            val action = action(id) ?: return@mapNotNull null
            when (id) {
                LIST_SESSIONS, LOGIN -> id.takeIf { sessions }
                SEARCH -> id
                else -> id.takeIf {
                    val normalize = { value: kotlinx.serialization.json.JsonElement?, defs: Map<String, kotlinx.serialization.json.JsonElement> ->
                        value?.let { runCatching { ai.openox.ox.runtime.services.web.ModelServiceContract.normalized(it, defs) }.getOrNull() }
                    }
                    val input = normalize(action["inputSchema"], definitions)
                    val output = normalize(action["outputSchema"], definitions)
                    input != null && output != null && input == normalize(expected["inputSchema"], emptyMap()) && output == normalize(expected["outputSchema"], emptyMap())
                }
            }
        }
    }

    fun action(id: String): JsonObject? = actions.firstOrNull { it.string("id") == id }

    fun resolvedBaseUrl(action: JsonObject, input: JsonObject): String? {
        val base = action.string("baseUrl") ?: manifest.string("baseUrl") ?: return null
        val url = base.toHttpUrlOrNull() ?: return base
        val builder = url.newBuilder().query(null)
        for (index in 0 until url.querySize) {
            val name = url.queryParameterName(index)
            val value = url.queryParameterValue(index)
            val field = value?.takeIf { it.length > 2 && it.first() == '{' && it.last() == '}' }?.drop(1)?.dropLast(1)?.takeIf { TEMPLATE.matches(it) }
            when {
                field == null -> builder.addQueryParameter(name, value)
                else -> input.string(field)?.let { builder.addQueryParameter(name, it) }
            }
        }
        return builder.build().toString()
    }

    fun owns(host: String): Boolean = host == domain || host.endsWith(".$domain")

    fun qualified(action: String) = "web:$domain:$action"

    fun summary(attached: Boolean) = buildJsonObject {
        put("domain", domain)
        put("name", name)
        description?.let { put("description", it) }
        put("kind", "web")
        put("login", if (sessions) "unknown" else "notRequired")
        put("attached", attached)
        put("repository", repository)
        put("repositoryProvenance", provenance)
        put("faviconUrl", manifest.string("faviconUrl"))
    }

    fun contract(action: JsonObject) = buildJsonObject {
        (action.string("description") ?: action.string("label"))?.let { put("description", it) }
        put("requireAuth", action.flag("requireAuth"))
        if (action.flag("requireApproval")) put("requireApproval", true)
        (action.string("baseUrl") ?: manifest.string("baseUrl"))?.let { put("baseUrl", it) }
        put("inputSchema", scoped(action["inputSchema"] as? JsonObject ?: JsonObject(emptyMap())))
        (action["outputSchema"] as? JsonObject)?.let { put("outputSchema", scoped(it)) }
    }

    private fun scoped(schema: JsonObject): JsonObject = manifest["\$defs"]?.let { JsonObject(schema + ("\$defs" to it)) } ?: schema

    companion object {
        const val LIST_SESSIONS = "listSessions"
        const val LOGIN = "login"
        const val SEARCH = "search"
        val STANDARD = listOf(LIST_SESSIONS, LOGIN, SEARCH)
        private val TEMPLATE = Regex("^[A-Za-z_][A-Za-z0-9_]*$")
    }
}

class ServiceEntry(val domain: String, val repository: String, val definition: ServiceDefinition?, val manifestPath: String, val error: String?)

internal fun JsonObject.string(key: String): String? = (this[key] as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull

internal fun JsonObject.flag(key: String): Boolean = (this[key] as? JsonPrimitive)?.booleanOrNull == true

object ServiceManifest {
    fun localized(manifest: JsonObject, locale: String?): JsonObject {
        val overlay = locale?.let { (manifest["locales"] as? JsonObject)?.get(it) as? JsonObject }
        val base = manifest - "locales"
        if (overlay == null) return JsonObject(base)
        val result = base.toMutableMap()
        overlay.string("name")?.let { result["name"] = JsonPrimitive(it) }
        overlay.string("description")?.let { result["description"] = JsonPrimitive(it) }
        val actionOverlays = overlay["actions"] as? JsonObject
        val actions = manifest["actions"] as? JsonArray
        if (actionOverlays != null && actions != null) {
            result["actions"] = JsonArray(actions.map { action ->
                val fields = action as? JsonObject ?: return@map action
                val entry = fields.string("id")?.let { actionOverlays[it] as? JsonObject } ?: return@map action
                val updated = fields.toMutableMap()
                entry.string("label")?.let { updated["label"] = JsonPrimitive(it) }
                entry.string("description")?.let { updated["description"] = JsonPrimitive(it) }
                JsonObject(updated)
            })
        }
        return JsonObject(result)
    }
}

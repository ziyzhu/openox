package ai.openox.ox.runtime.services.repository

import ai.openox.ox.runtime.services.mcp.RemoteMCPService
import ai.openox.ox.runtime.services.mcp.RemoteMCPTransport
import ai.openox.ox.runtime.services.native.NativePermission
import ai.openox.ox.runtime.services.string
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonObject
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull

data class IOSCatalogManifest(
    val domain: String,
    val name: String,
    val description: String?,
    val icon: Icon?,
    val faviconUrl: String?,
    val permission: NativePermission?,
    val supportedIOS: JsonObject,
    val actions: List<JsonElement>,
    val locales: Map<String, LocaleOverlay>?,
) {
    data class Icon(val asset: String?, val system: String?) {
        val isValid: Boolean get() = (asset != null && system == null && asset.isNotEmpty()) || (asset == null && system != null && system.isNotEmpty())

        val jsonValue: JsonObject get() = buildJsonObject { if (asset != null) put("asset", asset) else put("system", system.orEmpty()) }
    }

    data class ActionLocale(val label: String?, val description: String?)

    data class LocaleOverlay(val name: String?, val description: String?, val actions: Map<String, ActionLocale>?)

    val isValid: Boolean get() = DOMAIN.matches(domain) && name.isNotEmpty() && (icon?.isValid == true || faviconUrl != null)

    fun localized(locale: String?): IOSCatalogManifest {
        val overlay = locale?.let { locales?.get(it) } ?: return this
        val localizedActions = actions.map { action ->
            val fields = action as? JsonObject ?: return@map action
            val entry = fields.string("id")?.let { overlay.actions?.get(it) } ?: return@map action
            JsonObject(fields + listOfNotNull(entry.label?.let { "label" to JsonPrimitive(it) }, entry.description?.let { "description" to JsonPrimitive(it) }))
        }
        return copy(name = overlay.name ?: name, description = overlay.description ?: description, actions = localizedActions, locales = null)
    }

    val jsonValue: JsonObject
        get() = buildJsonObject {
            put("domain", domain)
            put("name", name)
            put("supportedIOS", supportedIOS)
            put("actions", JsonArray(actions))
            description?.let { put("description", it) }
            icon?.let { put("icon", it.jsonValue) }
            faviconUrl?.let { put("faviconUrl", it) }
            permission?.let { put("permission", it.raw) }
        }

    companion object {
        private val DOMAIN = Regex("^ios:[a-z0-9]+(?:[.-][a-z0-9]+)*$")

        fun decode(fields: JsonObject): IOSCatalogManifest? {
            val domain = fields.string("domain") ?: return null
            val name = fields.string("name") ?: return null
            val supported = fields["supportedIOS"] as? JsonObject ?: return null
            val actions = fields["actions"] as? JsonArray ?: return null
            val icon = (fields["icon"] as? JsonObject)?.let { Icon(it.string("asset"), it.string("system")) }
            val permission = fields.string("permission")?.let { NativePermission.of(it) ?: return null }
            val locales = (fields["locales"] as? JsonObject)?.mapNotNull { (locale, value) ->
                val overlay = value as? JsonObject ?: return@mapNotNull null
                val overlayActions = (overlay["actions"] as? JsonObject)?.mapNotNull { (id, entry) ->
                    (entry as? JsonObject)?.let { id to ActionLocale(it.string("label"), it.string("description")) }
                }?.toMap()
                locale to LocaleOverlay(overlay.string("name"), overlay.string("description"), overlayActions)
            }?.toMap()
            return IOSCatalogManifest(domain, name, fields.string("description"), icon, fields.string("faviconUrl"), permission, supported, actions, locales)
        }
    }
}

data class MCPCatalogManifest(
    val id: String,
    val name: String,
    val description: String? = null,
    val endpoint: String,
    val faviconUrl: String? = null,
    val transport: RemoteMCPTransport? = null,
    val locales: Map<String, LocaleOverlay>? = null,
) {
    data class LocaleOverlay(val name: String?, val description: String?)

    fun localized(locale: String?): MCPCatalogManifest {
        val overlay = locale?.let { locales?.get(it) } ?: return this
        return copy(name = overlay.name ?: name, description = overlay.description ?: description, locales = null)
    }

    val isValid: Boolean get() = ID.matches(id) && name.isNotEmpty() && RemoteMCPService.allowsEndpoint(endpoint)

    fun encoded(): JsonObject = buildJsonObject {
        description?.let { put("description", it) }
        put("endpoint", endpoint)
        faviconUrl?.let { put("faviconUrl", it) }
        put("id", id)
        locales?.let { overlays ->
            putJsonObject("locales") {
                overlays.toSortedMap().forEach { (locale, overlay) ->
                    putJsonObject(locale) {
                        overlay.description?.let { put("description", it) }
                        overlay.name?.let { put("name", it) }
                    }
                }
            }
        }
        put("name", name)
        transport?.let { put("transport", it.raw) }
    }

    companion object {
        private val ID = Regex("^[a-z0-9]+(?:[.-][a-z0-9]+)*$")

        fun decode(fields: JsonObject): MCPCatalogManifest? {
            val transport = fields.string("transport")?.let { RemoteMCPTransport.of(it) ?: return null }
            val locales = (fields["locales"] as? JsonObject)?.mapNotNull { (locale, value) ->
                (value as? JsonObject)?.let { locale to LocaleOverlay(it.string("name"), it.string("description")) }
            }?.toMap()
            return MCPCatalogManifest(
                id = fields.string("id") ?: return null,
                name = fields.string("name") ?: return null,
                description = fields.string("description"),
                endpoint = fields.string("endpoint") ?: return null,
                faviconUrl = fields.string("faviconUrl"),
                transport = transport,
                locales = locales,
            )
        }

        fun identifier(endpoint: String, taken: Set<String>): String {
            val labels = endpoint.toHttpUrlOrNull()?.host.orEmpty().lowercase().split('.').map { it.replace(Regex("[^a-z0-9]+"), "-").trim('-') }.filter { it.isNotEmpty() }
            val base = labels.joinToString(".").ifEmpty { "mcp" }
            var candidate = base
            var suffix = 2
            while (candidate in taken) candidate = "$base-${suffix++}"
            return candidate
        }
    }
}

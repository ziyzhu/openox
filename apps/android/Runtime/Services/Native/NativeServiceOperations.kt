package ai.openox.ox.runtime.services.native

import ai.openox.ox.runtime.services.ServiceManifest
import ai.openox.ox.runtime.services.repository.Repository
import ai.openox.ox.runtime.vm.OxFunctionError
import android.content.Context
import java.io.File
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.add
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonArray
import kotlinx.serialization.json.putJsonObject

/**
 * The bundled `ios:` native services (calendar, contacts, location, messages, notifications, reminders) and their
 * Android implementations, as iOS NativeServiceOperations: listing, inspection, permission actions and dispatch.
 */
class NativeServiceOperations(
    internal val context: Context,
    private val repository: Repository,
    private val locale: () -> String?,
    /** Asks the user to pick one option; null when cancelled. */
    internal val choose: suspend (conversation: Int, body: String, options: List<String>) -> String?,
) {
    class Service(val domain: String, val manifest: JsonObject) {
        val permission: NativePermission? get() = NativePermission.of((manifest["permission"] as? JsonPrimitive)?.contentOrNull)
        val actions: List<JsonObject> get() = (manifest["actions"] as? JsonArray).orEmpty().filterIsInstance<JsonObject>()
        val name: String get() = (manifest["name"] as? JsonPrimitive)?.contentOrNull ?: domain
        fun action(id: String) = actions.firstOrNull { (it["id"] as? JsonPrimitive)?.contentOrNull == id }
    }

    internal val calendar = CalendarProvider(context)
    internal val contacts = ContactsProvider(context)
    internal val location = LocationProvider(context)
    internal val maps = MapProvider(context)
    internal val notifications = NotificationProvider(context)

    suspend fun services(): List<Service> = repository.monoRepository().active.filterValues { it.kind == Repository.ServiceKind.IOS }.mapNotNull { (domain, source) ->
        runCatching { Json.parseToJsonElement(File(source.root, "service.json").readText()) as JsonObject }.getOrNull()
            ?.let { Service(domain, ServiceManifest.localized(it, locale())) }
    }.sortedBy { it.domain }

    suspend fun find(domain: String): Service? = services().firstOrNull { it.domain == domain.trim().lowercase() || it.domain == "ios:${domain.trim().lowercase()}" }

    fun login(service: Service): String = when (service.permission?.state(context)) {
        null -> "notRequired"
        NativePermissionState.Granted -> "authorized"
        NativePermissionState.Denied -> "notAuthorized"
        NativePermissionState.NotDetermined -> "signedOut"
    }

    fun summary(service: Service, attached: Boolean) = buildJsonObject {
        put("domain", service.domain)
        put("name", service.name)
        (service.manifest["description"] as? JsonPrimitive)?.contentOrNull?.let { put("description", it) }
        put("kind", "ios")
        put("login", login(service))
        put("attached", attached)
        (service.manifest["faviconUrl"] as? JsonPrimitive)?.contentOrNull?.let { put("faviconUrl", it) }
    }

    fun inspect(service: Service, attached: Boolean): JsonObject = buildJsonObject {
        put("service", summary(service, attached))
        putJsonArray("standardActions") {
            add("permissionStatus")
            add("requestPermission")
        }
        putJsonObject("actions") {
            service.actions.forEach { action ->
                put((action["id"] as? JsonPrimitive)?.contentOrNull.orEmpty(), buildJsonObject {
                    (action["description"] ?: action["label"])?.let { put("description", it) }
                    put("requireAuth", action["requireAuth"] ?: JsonPrimitive(false))
                    if ((action["requireApproval"] as? JsonPrimitive)?.content == "true") put("requireApproval", true)
                    action["inputSchema"]?.let { put("inputSchema", it) }
                    action["outputSchema"]?.let { put("outputSchema", it) }
                })
            }
        }
        putJsonArray("secrets") {}
    }

    /** permissionStatus and requestPermission, as iOS invokeStandardServiceAction for native services. */
    suspend fun standard(service: Service, actionId: String): JsonObject {
        val permission = service.permission
        if (actionId == "permissionStatus") return buildJsonObject {
            put("state", when (permission?.state(context)) {
                null -> "notRequired"
                NativePermissionState.Granted -> "authorized"
                NativePermissionState.Denied -> "denied"
                NativePermissionState.NotDetermined -> "authorizationRequired"
            })
        }
        if (permission == null) return buildJsonObject {
            put("completed", true)
            put("completion", "notRequired")
            put("state", "notRequired")
        }
        val state = permission.request(context)
        if (state != NativePermissionState.Granted) throw OxFunctionError("handoff_incomplete", "${service.name} access was not granted. Tell the user it can be allowed in Settings › Apps › Ox › Permissions. Do not request it again automatically.")
        return buildJsonObject {
            put("completed", true)
            put("completion", "authorized")
            put("state", "authorized")
        }
    }

    /** Dispatches a native action to its provider, as iOS NativeServiceOperations.invoke. */
    suspend fun invoke(conversation: Int, service: Service, actionId: String, input: JsonObject): JsonElement = when (service.domain to actionId) {
        "ios:location" to "current" -> currentLocation()
        "ios:location" to "searchNearby" -> maps.searchNearby()
        "ios:location" to "resolve" -> resolveLocation(input.text("query"), (input["limit"] as? JsonPrimitive)?.contentOrNull?.toIntOrNull())
        "ios:location" to "route" -> maps.route()
        "ios:location" to "openInMaps" -> openLocationInMaps(input.text("placeID"), input.text("directionsMode"))
        "ios:notifications" to "schedule" -> {
            val schedule = input["schedule"] as? JsonObject ?: JsonObject(emptyMap())
            scheduleNotification(
                input.text("title"), input.text("body"),
                schedule.text("dateTime").takeIf { schedule.text("type") == "absolute" },
                (schedule["seconds"] as? JsonPrimitive)?.contentOrNull?.toDoubleOrNull().takeIf { schedule.text("type") == "relative" },
            )
        }
        "ios:notifications" to "cancel" -> cancelNotification(input.text("id"))
        "ios:calendar" to "addEvent" -> addCalendarEvent(input["options"] as? JsonObject)
        "ios:reminders" to "add" -> addReminder(input["options"] as? JsonObject)
        "ios:messages" to "compose" -> composeMessage(conversation, input["options"] as? JsonObject)
        "ios:contacts" to "search" -> searchContacts(input.text("query"))
        else -> throw OxFunctionError("unknown_action", "${service.domain}:$actionId is not an action of this service")
    }

    internal fun JsonObject.text(key: String) = (this[key] as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull
}

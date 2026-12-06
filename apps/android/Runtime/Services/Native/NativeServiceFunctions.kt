package ai.openox.ox.runtime.services.native

import ai.openox.ox.diagnostics.OxLog
import ai.openox.ox.platform.models.L10n
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.put

/** Each native action's argument checks and provider call, as iOS NativeServiceFunctions. */
private fun fail(message: String): Nothing = throw ai.openox.ox.runtime.vm.OxFunctionError("invalid_arguments", message)

private inline fun <T> provider(body: () -> T): T = try {
    body()
} catch (error: ai.openox.ox.runtime.vm.OxFunctionError) {
    throw error
} catch (error: Exception) {
    if (error is kotlinx.coroutines.CancellationException) throw error
    throw ai.openox.ox.runtime.vm.OxFunctionError("unavailable", error.message ?: "The action failed")
}

internal suspend fun NativeServiceOperations.currentLocation(): JsonElement = provider { location.current() }

internal suspend fun NativeServiceOperations.resolveLocation(query: String?, limit: Int?): JsonElement =
    provider { maps.resolve(query ?: fail("ios:location:resolve: 'query' is required."), limit ?: 5) }

internal fun NativeServiceOperations.openLocationInMaps(placeID: String?, directionsMode: String?): JsonElement =
    provider { maps.openInMaps(placeID ?: fail("ios:location:openInMaps: 'placeID' is required."), directionsMode) }

internal suspend fun NativeServiceOperations.addCalendarEvent(options: JsonObject?): JsonElement {
    val opts = options ?: JsonObject(emptyMap())
    val title = opts.text("title")?.trim()?.takeIf { it.isNotEmpty() } ?: fail("ios:calendar:addEvent: 'title' is required.")
    return provider { calendar.addEvent(title, opts.text("start"), opts.text("end"), opts.text("location"), opts.text("notes")) }
}

internal suspend fun NativeServiceOperations.addReminder(options: JsonObject?): JsonElement {
    val opts = options ?: JsonObject(emptyMap())
    val title = opts.text("title")?.trim()?.takeIf { it.isNotEmpty() } ?: fail("ios:reminders:add: 'title' is required.")
    return provider { calendar.addReminder(title, opts.text("due"), opts.text("notes")) }
}

internal suspend fun NativeServiceOperations.searchContacts(query: String?): JsonElement {
    val clean = query?.trim()?.takeIf { it.isNotEmpty() } ?: fail("ios:contacts:search: 'query' is required.")
    return provider { contacts.search(clean) }
}

internal suspend fun NativeServiceOperations.scheduleNotification(title: String?, body: String?, fireAt: String?, inSeconds: Double?): JsonElement {
    val clean = title?.trim()?.takeIf { it.isNotEmpty() } ?: fail("ios:notifications:schedule: 'title' is required.")
    return provider { notifications.schedule(clean, body, fireAt, inSeconds) }
}

internal fun NativeServiceOperations.cancelNotification(id: String?): JsonElement {
    notifications.cancel(id?.trim()?.takeIf { it.isNotEmpty() } ?: fail("ios:notifications:cancel: 'id' is required."))
    return JsonNull
}

/** Confirms in Ox, then opens the SMS composer with recipients resolved from Contacts, as iOS composeMessage. */
internal suspend fun NativeServiceOperations.composeMessage(conversation: Int, options: JsonObject?): JsonElement {
    val opts = options ?: JsonObject(emptyMap())
    val queries = when (val to = opts["to"]) {
        is JsonPrimitive -> listOfNotNull(to.contentOrNull?.trim()?.takeIf { it.isNotEmpty() })
        is JsonArray -> to.mapNotNull { (it as? JsonPrimitive)?.contentOrNull?.trim()?.takeIf(String::isNotEmpty) }
        else -> emptyList()
    }
    val body = opts.text("body")?.trim()
    if (!MessageComposer.canSend(context)) throw ai.openox.ox.runtime.vm.OxFunctionError("unavailable", "This device can't send text messages.")
    val recipients = queries.flatMap { query ->
        if (query.all { it in "+0123456789 ()-." } && query.count(Char::isDigit) >= 5) listOf(query)
        else provider { contacts.resolve(query) }.map { it.number }.distinct().takeIf { it.size == 1 }.orEmpty()
    }
    val display = queries.joinToString(", ")
    val header = if (display.isEmpty()) L10n.string("Send a message") else L10n.string("Message %@").replace("%@", display)
    val open = L10n.string("Open Messages")
    val choice = choose(conversation, if (!body.isNullOrEmpty()) "$header\n\n$body" else header, listOf(open, L10n.string("Not now")))
    if (choice != open) return buildJsonObject { put("disposition", "cancelled") }
    OxLog.info("nativeService.messages.compose", "recipients" to recipients.size)
    return buildJsonObject { put("disposition", provider { MessageComposer.present(context, recipients, body) }) }
}

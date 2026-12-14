package ai.openox.ox.runtime.services.native

import ai.openox.ox.diagnostics.OxLog
import ai.openox.ox.platform.models.ISODate
import android.content.ContentValues
import android.content.Context
import android.provider.CalendarContract
import java.util.TimeZone
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

/**
 * Adds events and reminders without reading the calendar, as iOS CalendarProvider. Android has no Reminders store,
 * so a reminder is a timed calendar event with an alert at its due time.
 */
class CalendarProvider(private val context: Context) {
    class CalendarError(message: String) : Exception(message)

    suspend fun addEvent(title: String, start: String?, end: String?, location: String?, notes: String?): JsonObject {
        val startText = start?.trim()?.takeIf { it.isNotEmpty() } ?: throw CalendarError("'start' is required and must be an ISO-8601 timestamp, e.g. 2026-06-25T09:00:00Z.")
        val startDate = ISODate.parse(startText) ?: throw CalendarError("'start' must be an ISO-8601 timestamp, e.g. 2026-06-25T09:00:00Z.")
        val endDate = end?.trim()?.takeIf { it.isNotEmpty() }?.let { ISODate.parse(it) ?: throw CalendarError("'end' must be an ISO-8601 timestamp, e.g. 2026-06-25T09:00:00Z.") }
            ?: startDate.plusSeconds(3600)
        ensureAccess(NativePermission.Calendar, "Calendar access is off for Ox. Ask the user to allow it in Settings › Apps › Ox › Permissions › Calendar, then try again.")
        val id = insert(title, startDate.toEpochMilli(), endDate.toEpochMilli(), location, notes, alert = false)
        OxLog.info("calendar.addEvent", "saved" to true)
        return buildJsonObject {
            put("id", id)
            put("title", title)
            put("start", ISODate.string(startDate))
            put("end", ISODate.string(endDate))
        }
    }

    suspend fun addReminder(title: String, due: String?, notes: String?): JsonObject {
        val dueDate = due?.trim()?.takeIf { it.isNotEmpty() }?.let { ISODate.parse(it) ?: throw CalendarError("'due' must be an ISO-8601 timestamp, e.g. 2026-06-25T09:00:00Z.") }
        ensureAccess(NativePermission.Reminders, "Reminders access is off for Ox. Ask the user to allow Calendar in Settings › Apps › Ox › Permissions, then try again.")
        val at = (dueDate ?: java.time.Instant.now().plusSeconds(3600)).toEpochMilli()
        val id = insert(title, at, at + 15 * 60_000, null, notes, alert = dueDate != null)
        OxLog.info("calendar.addReminder", "hasDue" to (dueDate != null))
        return buildJsonObject {
            put("id", id)
            put("title", title)
            put("due", dueDate?.let(ISODate::string))
        }
    }

    private suspend fun ensureAccess(permission: NativePermission, denied: String) {
        if (permission.request(context) != NativePermissionState.Granted) throw CalendarError(denied)
    }

    private suspend fun insert(title: String, start: Long, end: Long, location: String?, notes: String?, alert: Boolean): String = withContext(Dispatchers.IO) {
        val resolver = context.contentResolver
        val calendar = resolver.query(
            CalendarContract.Calendars.CONTENT_URI, arrayOf(CalendarContract.Calendars._ID),
            "${CalendarContract.Calendars.VISIBLE} = 1 AND ${CalendarContract.Calendars.CALENDAR_ACCESS_LEVEL} >= ${CalendarContract.Calendars.CAL_ACCESS_CONTRIBUTOR}",
            null, "${CalendarContract.Calendars.IS_PRIMARY} DESC",
        )?.use { if (it.moveToFirst()) it.getLong(0) else null } ?: throw CalendarError("The user has no default calendar to add events to.")
        val event = resolver.insert(CalendarContract.Events.CONTENT_URI, ContentValues().apply {
            put(CalendarContract.Events.CALENDAR_ID, calendar)
            put(CalendarContract.Events.TITLE, title)
            put(CalendarContract.Events.DTSTART, start)
            put(CalendarContract.Events.DTEND, end)
            put(CalendarContract.Events.EVENT_TIMEZONE, TimeZone.getDefault().id)
            location?.trim()?.takeIf { it.isNotEmpty() }?.let { put(CalendarContract.Events.EVENT_LOCATION, it) }
            notes?.trim()?.takeIf { it.isNotEmpty() }?.let { put(CalendarContract.Events.DESCRIPTION, it) }
        }) ?: throw CalendarError("The calendar did not accept the event.")
        val id = event.lastPathSegment.orEmpty()
        if (alert) resolver.insert(CalendarContract.Reminders.CONTENT_URI, ContentValues().apply {
            put(CalendarContract.Reminders.EVENT_ID, id.toLong())
            put(CalendarContract.Reminders.MINUTES, 0)
            put(CalendarContract.Reminders.METHOD, CalendarContract.Reminders.METHOD_ALERT)
        })
        id
    }
}

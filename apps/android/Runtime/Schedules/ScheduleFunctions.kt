package ai.openox.ox.runtime.schedules

import ai.openox.ox.diagnostics.OxLog
import ai.openox.ox.runtime.vm.Actions
import ai.openox.ox.runtime.vm.OxFunctionError
import java.time.Instant
import java.time.ZoneId
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.put

internal class ScheduleFunctions(
    private val schedules: Schedules,
    private val conversationID: (Int) -> String,
    private val approve: suspend (conversation: Int, action: String, prompt: String) -> Boolean,
    private val runNow: suspend (id: String) -> Unit,
    private val requireServices: suspend (List<String>) -> Unit,
) {
    suspend fun call(conversation: Int, name: String, arguments: JsonObject): JsonElement = try {
        when (name) {
            "ox.schedule.list" -> buildJsonArray { schedules.also { it.load() }.all.sortedBy { it.nextFireAt ?: Instant.MAX }.forEach { add(it.result()) } }
            "ox.schedule.create" -> create(conversation, arguments)
            "ox.schedule.delete" -> {
                val schedule = owned(arguments)
                authorize(conversation, Actions.scheduleDelete, "Delete the schedule “${schedule.name}”? This can't be undone.")
                schedules.delete(schedule.id)
                OxLog.info("schedule.delete", "id" to schedule.id)
                buildJsonObject {
                    put("id", schedule.id)
                    put("deleted", true)
                }
            }
            "ox.schedule.enable" -> {
                val schedule = owned(arguments)
                val enabled = (arguments["enabled"] as? JsonPrimitive)?.booleanOrNull ?: throw ScheduleError("Provide enabled.")
                authorize(conversation, Actions.scheduleEnable, if (enabled) "Turn on the schedule “${schedule.name}”?" else "Pause the schedule “${schedule.name}”?")
                if (enabled) requireServices(schedule.services)
                schedules.setEnabled(schedule.id, enabled)
                schedules.all.first { it.id == schedule.id }.result()
            }
            "ox.schedule.run" -> {
                val schedule = owned(arguments)
                authorize(conversation, Actions.scheduleRun, "Run the schedule “${schedule.name}” now?")
                requireServices(schedule.services)
                runNow(schedule.id)
                buildJsonObject {
                    put("id", schedule.id)
                    put("started", true)
                }
            }
            "ox.schedule.complete" -> {
                val (id, token) = schedules.run(conversation) ?: throw ScheduleError("Only an active scheduled check can complete its own schedule.")
                schedules.complete(id, token)
                buildJsonObject {
                    put("id", id)
                    put("completed", true)
                }
            }
            else -> throw OxFunctionError("unavailable", "$name is not available on this device yet")
        }
    } catch (error: ScheduleError) {
        throw OxFunctionError("invalid_arguments", error.message ?: "The schedule operation failed")
    }

    private suspend fun create(conversation: Int, arguments: JsonObject): JsonElement {
        val name = arguments.text("name") ?: throw ScheduleError("The schedule is invalid.")
        val prompt = arguments.text("prompt") ?: throw ScheduleError("The schedule is invalid.")
        val zone = arguments.text("timeZone") ?: ZoneId.systemDefault().id
        val recurrence = when (arguments.text("frequency")) {
            "interval" -> ScheduleRecurrence.Interval(arguments.int("intervalSeconds") ?: throw ScheduleError("Choose a valid schedule time and time zone."))
            "once" -> {
                val fireAt = arguments.text("fireAt")?.let { runCatching { parseDate(it) }.getOrNull() }
                if (fireAt == null || fireAt <= Instant.now()) throw ScheduleError("ox.schedule.create: fireAt must be a future ISO-8601 timestamp for a one-time schedule.")
                ScheduleRecurrence.Once(fireAt)
            }
            "daily" -> ScheduleRecurrence.Daily(
                arguments.int("hour") ?: throw ScheduleError("ox.schedule.create: hour and minute are required for a daily schedule."),
                arguments.int("minute") ?: throw ScheduleError("ox.schedule.create: hour and minute are required for a daily schedule."), zone,
            )
            "weekly" -> {
                val weekday = WEEKDAYS[arguments.text("weekday")?.lowercase()]
                val hour = arguments.int("hour")
                val minute = arguments.int("minute")
                if (weekday == null || hour == null || minute == null) throw ScheduleError("ox.schedule.create: weekday, hour, and minute are required for a weekly schedule.")
                ScheduleRecurrence.Weekly(weekday, hour, minute, zone)
            }
            else -> throw ScheduleError("ox.schedule.create: frequency must be once, interval, daily, or weekly.")
        }
        val deadline = arguments.text("deadline")?.let(::parseDate)
        val services = (arguments["services"] as? JsonArray).orEmpty().mapNotNull { (it as? JsonPrimitive)?.contentOrNull }
        requireServices(services)
        authorize(conversation, Actions.scheduleCreate, "Create the schedule “${name.trim()}” (${recurrence.summary})?")
        schedules.load()
        val schedule = schedules.create(
            name, prompt, services, arguments.text("condition")?.takeIf { it.isNotBlank() }, deadline,
            if (arguments.text("conversation") == "current") conversationID(conversation) else null, recurrence,
        )
        OxLog.info("schedule.create", "id" to schedule.id, "frequency" to arguments.text("frequency"), "conditional" to (schedule.condition != null))
        return schedule.result()
    }

    private suspend fun owned(arguments: JsonObject): Schedule {
        schedules.load()
        val id = arguments.text("id")?.uppercase()
        return schedules.all.firstOrNull { it.id == id } ?: throw ScheduleError("No schedule with id '${arguments.text("id")}' exists in this Profile.")
    }

    private suspend fun authorize(conversation: Int, action: String, prompt: String) {
        if (!approve(conversation, action, prompt)) throw OxFunctionError("permission_denied", "The user did not allow this schedule change. Stop and do not retry unless the user asks")
    }

    private fun JsonObject.text(key: String): String? = (this[key] as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull
    private fun JsonObject.int(key: String): Int? = (this[key] as? JsonPrimitive)?.intOrNull

    private companion object {
        val WEEKDAYS = mapOf("sunday" to 1, "monday" to 2, "tuesday" to 3, "wednesday" to 4, "thursday" to 5, "friday" to 6, "saturday" to 7)
    }
}

package ai.openox.ox.runtime.schedules

import ai.openox.ox.diagnostics.OxLog
import ai.openox.ox.platform.Device
import ai.openox.ox.runtime.durable.AgentRuntime
import java.time.DayOfWeek
import java.time.Instant
import java.time.ZoneId
import java.time.ZonedDateTime
import java.time.temporal.ChronoUnit
import java.time.temporal.TemporalAdjusters
import java.util.UUID
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonArray
import kotlinx.serialization.json.putJsonObject
import kotlinx.serialization.json.add

class ScheduleError(message: String) : Exception(message)

sealed interface ScheduleRecurrence {
    data class Interval(val seconds: Int) : ScheduleRecurrence
    data class Once(val fireAt: Instant) : ScheduleRecurrence
    data class Daily(val hour: Int, val minute: Int, val timeZone: String) : ScheduleRecurrence
    data class Weekly(val weekday: Int, val hour: Int, val minute: Int, val timeZone: String) : ScheduleRecurrence

    val isRecurring: Boolean get() = this !is Once

    fun validate() {
        val valid = when (this) {
            is Interval -> seconds in 30..31_536_000
            is Once -> true
            is Daily -> hour in 0..23 && minute in 0..59 && zone(timeZone) != null
            is Weekly -> weekday in 1..7 && hour in 0..23 && minute in 0..59 && zone(timeZone) != null
        }
        if (!valid) throw ScheduleError("Choose a valid schedule time and time zone.")
    }

    fun next(after: Instant): Instant? = when (this) {
        is Interval -> after.plusSeconds(seconds.toLong())
        is Once -> fireAt.takeIf { it > after }
        is Daily -> {
            val now = ZonedDateTime.ofInstant(after, zone(timeZone)!!)
            var candidate = now.withHour(hour).withMinute(minute).truncatedTo(ChronoUnit.MINUTES)
            if (!candidate.isAfter(now)) candidate = candidate.plusDays(1).withHour(hour).withMinute(minute)
            candidate.toInstant()
        }
        is Weekly -> {
            val now = ZonedDateTime.ofInstant(after, zone(timeZone)!!)
            val day = DayOfWeek.of(if (weekday == 1) 7 else weekday - 1)
            var candidate = now.with(TemporalAdjusters.nextOrSame(day)).withHour(hour).withMinute(minute).truncatedTo(ChronoUnit.MINUTES)
            if (!candidate.isAfter(now)) candidate = candidate.plusWeeks(1).withHour(hour).withMinute(minute)
            candidate.toInstant()
        }
    }

    val summary: String get() = when (this) {
        is Interval -> "every $seconds seconds"
        is Once -> "once at ${iso(fireAt)}"
        is Daily -> "daily at %02d:%02d %s".format(hour, minute, timeZone)
        is Weekly -> "weekly on weekday $weekday at %02d:%02d %s".format(hour, minute, timeZone)
    }

    fun encode(): JsonObject = buildJsonObject {
        when (val value = this@ScheduleRecurrence) {
            is Interval -> { put("type", "interval"); put("seconds", value.seconds) }
            is Once -> { put("type", "once"); put("fireAt", iso(value.fireAt)) }
            is Daily -> { put("type", "daily"); put("hour", value.hour); put("minute", value.minute); put("timeZone", value.timeZone) }
            is Weekly -> { put("type", "weekly"); put("weekday", value.weekday); put("hour", value.hour); put("minute", value.minute); put("timeZone", value.timeZone) }
        }
    }

    companion object {
        fun zone(identifier: String): ZoneId? = runCatching { ZoneId.of(identifier) }.getOrNull()

        fun decode(value: JsonObject): ScheduleRecurrence {
            fun int(key: String) = (value[key] as? JsonPrimitive)?.intOrNull ?: throw ScheduleError("The schedule is invalid.")
            fun text(key: String) = (value[key] as? JsonPrimitive)?.contentOrNull ?: throw ScheduleError("The schedule is invalid.")
            return when (text("type")) {
                "interval" -> Interval(int("seconds"))
                "once" -> Once(parseDate(text("fireAt")))
                "daily" -> Daily(int("hour"), int("minute"), text("timeZone"))
                "weekly" -> Weekly(int("weekday"), int("hour"), int("minute"), text("timeZone"))
                else -> throw ScheduleError("The schedule is invalid.")
            }.also { it.validate() }
        }
    }
}

sealed interface ScheduleState {
    data object Active : ScheduleState
    data class Running(val token: String) : ScheduleState
    data object Paused : ScheduleState
    data object Completed : ScheduleState
    data object Expired : ScheduleState
}

sealed interface ScheduleOutcome {
    data object Succeeded : ScheduleOutcome
    data class Failed(val message: String) : ScheduleOutcome
    data object Cancelled : ScheduleOutcome
}

data class Schedule(
    val id: String,
    val profileID: String,
    val name: String,
    val prompt: String,
    val services: List<String>,
    val condition: String?,
    val deadline: Instant?,
    val conversationID: String?,
    val recurrence: ScheduleRecurrence,
    val nextFireAt: Instant?,
    val state: ScheduleState,
    val createdAt: Instant,
    val lastRunAt: Instant? = null,
    val lastOutcome: ScheduleOutcome? = null,
    val lastConversationID: String? = null,
    val extra: JsonObject = JsonObject(emptyMap()),
) {
    val isEnabled: Boolean get() = state is ScheduleState.Active || state is ScheduleState.Running

    val status: String get() = when (state) {
        ScheduleState.Active -> "active"
        is ScheduleState.Running -> "running"
        ScheduleState.Paused -> "paused"
        ScheduleState.Completed -> "completed"
        ScheduleState.Expired -> "expired"
    }

    val expandedIntent: String get() = condition?.let {
        "$prompt\n\nThis is a scheduled condition check. Stop condition: $it\n" +
            "Check the condition now. If it is true, perform the requested final action and call ox.schedule.complete({ purpose: \"Condition met\" }).\n" +
            "If it is false, finish this check without completing the schedule; Ox will check again later. Do not sleep or poll inside this run."
    } ?: prompt

    fun encode(): JsonObject = JsonObject(extra + buildJsonObject {
        put("id", id)
        put("profileID", profileID)
        put("name", name)
        put("prompt", prompt)
        putJsonArray("services") { services.forEach { add(it) } }
        condition?.let { put("condition", it) }
        deadline?.let { put("deadline", iso(it)) }
        conversationID?.let { put("conversationID", it) }
        put("recurrence", recurrence.encode())
        nextFireAt?.let { put("nextFireAt", iso(it)) }
        putJsonObject("state") {
            when (state) {
                ScheduleState.Active -> putJsonObject("active") {}
                is ScheduleState.Running -> putJsonObject("running") { put("_0", state.token) }
                ScheduleState.Paused -> putJsonObject("paused") {}
                ScheduleState.Completed -> putJsonObject("completed") {}
                ScheduleState.Expired -> putJsonObject("expired") {}
            }
        }
        put("createdAt", iso(createdAt))
        lastRunAt?.let { put("lastRunAt", iso(it)) }
        lastOutcome?.let { outcome ->
            putJsonObject("lastOutcome") {
                when (outcome) {
                    ScheduleOutcome.Succeeded -> putJsonObject("succeeded") {}
                    ScheduleOutcome.Cancelled -> putJsonObject("cancelled") {}
                    is ScheduleOutcome.Failed -> putJsonObject("failed") { put("_0", outcome.message) }
                }
            }
        }
        lastConversationID?.let { put("lastChatID", it) }
    })

    companion object {
        private val KNOWN = setOf("id", "profileID", "name", "prompt", "services", "condition", "deadline", "conversationID", "recurrence", "nextFireAt", "state", "createdAt", "lastRunAt", "lastOutcome", "lastChatID")

        fun decode(value: JsonObject): Schedule {
            fun text(key: String) = (value[key] as? JsonPrimitive)?.takeIf { it.isString }?.content
            val state = (value["state"] as? JsonObject) ?: throw ScheduleError("The schedule is invalid.")
            val outcome = value["lastOutcome"] as? JsonObject
            return Schedule(
                id = text("id")?.uppercase() ?: throw ScheduleError("The schedule is invalid."),
                profileID = text("profileID")?.uppercase() ?: throw ScheduleError("The schedule is invalid."),
                name = text("name").orEmpty(),
                prompt = text("prompt").orEmpty(),
                services = (value["services"] as? kotlinx.serialization.json.JsonArray).orEmpty().mapNotNull { (it as? JsonPrimitive)?.contentOrNull },
                condition = text("condition"),
                deadline = text("deadline")?.let(::parseDate),
                conversationID = text("conversationID"),
                recurrence = ScheduleRecurrence.decode(value["recurrence"] as? JsonObject ?: throw ScheduleError("The schedule is invalid.")),
                nextFireAt = text("nextFireAt")?.let(::parseDate),
                state = when {
                    "active" in state -> ScheduleState.Active
                    "running" in state -> ScheduleState.Running(((state["running"] as? JsonObject)?.get("_0") as? JsonPrimitive)?.contentOrNull ?: "")
                    "paused" in state -> ScheduleState.Paused
                    "completed" in state -> ScheduleState.Completed
                    "expired" in state -> ScheduleState.Expired
                    else -> throw ScheduleError("The schedule is invalid.")
                },
                createdAt = text("createdAt")?.let(::parseDate) ?: throw ScheduleError("The schedule is invalid."),
                lastRunAt = text("lastRunAt")?.let(::parseDate),
                lastOutcome = outcome?.let {
                    when {
                        "succeeded" in it -> ScheduleOutcome.Succeeded
                        "cancelled" in it -> ScheduleOutcome.Cancelled
                        "failed" in it -> ScheduleOutcome.Failed(((it["failed"] as? JsonObject)?.get("_0") as? JsonPrimitive)?.contentOrNull.orEmpty())
                        else -> null
                    }
                },
                lastConversationID = text("lastChatID"),
                extra = JsonObject(value.filterKeys { it !in KNOWN }),
            )
        }
    }
}

fun iso(instant: Instant): String = instant.truncatedTo(ChronoUnit.SECONDS).toString()

fun parseDate(text: String): Instant = runCatching { java.time.OffsetDateTime.parse(text).toInstant() }.getOrElse { throw ScheduleError("Choose a valid ISO-8601 time.") }

class Schedules(private val runtime: AgentRuntime, private val profileID: String) {
    private val lock = Mutex()
    private var revision = -1
    var all: List<Schedule> = emptyList()
        private set
    private val activeRuns = mutableMapOf<Int, Pair<String, String>>()
    var onChange: (() -> Unit)? = null

    suspend fun load() = lock.withLock { loadLocked() }

    private suspend fun loadLocked() {
        if (revision >= 0) return
        val result = runtime.command(buildJsonObject { put("action", "schedulesRead") }) as JsonObject
        publish(result)
        val newDevice = (result["host"] as? JsonPrimitive)?.contentOrNull != Device.qualifiedID
        val recovered = all.map { schedule ->
            when {
                schedule.state is ScheduleState.Running -> schedule.copy(state = ScheduleState.Paused, lastOutcome = ScheduleOutcome.Failed("The previous check was interrupted. Review its conversation before resuming."))
                newDevice && schedule.state == ScheduleState.Active -> schedule.copy(state = ScheduleState.Paused)
                else -> schedule
            }
        }
        if (recovered != all || (newDevice && all.isNotEmpty())) save(recovered, "recover", "")
        OxLog.info("schedules.load", "count" to all.size)
    }

    private fun publish(result: JsonObject) {
        revision = (result["revision"] as? JsonPrimitive)?.intOrNull ?: throw ScheduleError("The schedule is invalid.")
        val records = result["records"] as? JsonObject ?: JsonObject(emptyMap())
        all = records.map { (key, value) ->
            Schedule.decode(value as JsonObject).also { if (it.id != key.uppercase() || it.profileID != profileID.uppercase()) throw ScheduleError("The schedule is invalid.") }
        }
    }

    private suspend fun mutate(reason: String, id: String, change: (List<Schedule>) -> List<Schedule>): List<Schedule> = lock.withLock {
        loadLocked()
        val updated = change(all)
        if (updated != all) save(updated, reason, id)
        all
    }

    private suspend fun save(schedules: List<Schedule>, reason: String, id: String) {
        validate(schedules)
        val result = runtime.command(buildJsonObject {
            put("action", "schedulesReplace")
            put("revision", revision)
            putJsonObject("records") { schedules.forEach { put(it.id, it.encode()) } }
            put("host", Device.qualifiedID)
        }) as JsonObject
        publish(result)
        OxLog.info("schedules.save", "reason" to reason, "id" to id, "count" to schedules.size, "revision" to revision)
        onChange?.invoke()
    }

    private fun validate(schedules: List<Schedule>) {
        if (schedules.size > MAX_COUNT) throw ScheduleError("Ox supports up to $MAX_COUNT schedules on this device.")
        if (schedules.map { it.id }.toSet().size != schedules.size) throw ScheduleError("Schedules contain duplicate identifiers.")
        schedules.forEach { schedule ->
            val valid = schedule.name.isNotBlank() && schedule.name.length <= 500 && schedule.prompt.isNotBlank() && schedule.prompt.length <= MAX_PROMPT &&
                schedule.services.size <= 100 && (schedule.condition?.let { it.isNotBlank() && it.length <= MAX_PROMPT } ?: true) &&
                when (schedule.state) {
                    ScheduleState.Active, is ScheduleState.Running -> schedule.nextFireAt != null
                    ScheduleState.Completed, ScheduleState.Expired -> schedule.nextFireAt == null
                    ScheduleState.Paused -> true
                } &&
                (schedule.condition == null || (schedule.recurrence.isRecurring && schedule.deadline != null && schedule.deadline > schedule.createdAt))
            if (!valid) throw ScheduleError("The schedule is invalid.")
            schedule.recurrence.validate()
        }
    }

    suspend fun create(name: String, prompt: String, services: List<String>, condition: String?, deadline: Instant?, conversationID: String?, recurrence: ScheduleRecurrence, now: Instant = Instant.now()): Schedule {
        recurrence.validate()
        val next = recurrence.next(now)
        if (next == null || (deadline != null && deadline <= next)) throw ScheduleError("Choose a time in the future.")
        val schedule = Schedule(UUID.randomUUID().toString().uppercase(), profileID.uppercase(), name.trim(), prompt.trim(), services, condition, deadline, conversationID, recurrence, next, ScheduleState.Active, now)
        mutate("create", schedule.id) {
            if (it.size >= MAX_COUNT) throw ScheduleError("Ox supports up to $MAX_COUNT schedules on this device.")
            it + schedule
        }
        return schedule
    }

    suspend fun delete(id: String) {
        mutate("delete", id) { all -> if (all.none { it.id == id }) throw ScheduleError("That schedule no longer exists.") else all.filter { it.id != id } }
    }

    suspend fun setEnabled(id: String, enabled: Boolean, now: Instant = Instant.now()) {
        mutate(if (enabled) "enable" else "disable", id) { all ->
            all.map { schedule ->
                if (schedule.id != id) schedule
                else if (enabled && schedule.state is ScheduleState.Running) schedule
                else if (enabled) {
                    if (schedule.deadline?.let { it <= now } == true) throw ScheduleError("Choose a time in the future.")
                    schedule.copy(state = ScheduleState.Active, nextFireAt = schedule.recurrence.next(now) ?: throw ScheduleError("Choose a time in the future."))
                } else schedule.copy(state = ScheduleState.Paused)
            }.also { updated -> if (updated.none { it.id == id }) throw ScheduleError("That schedule no longer exists.") }
        }
    }

    suspend fun fireNow(id: String, now: Instant = Instant.now()) {
        mutate("runNow", id) { all ->
            all.map { schedule ->
                if (schedule.id != id) schedule
                else if (schedule.state is ScheduleState.Running) throw ScheduleError("Pause this schedule before editing or running it again.")
                else if (schedule.deadline?.let { it <= now } == true) throw ScheduleError("Choose a time in the future.")
                else schedule.copy(nextFireAt = now, state = ScheduleState.Active)
            }.also { updated -> if (updated.none { it.id == id }) throw ScheduleError("That schedule no longer exists.") }
        }
    }

    fun due(now: Instant = Instant.now()): List<Schedule> = all.filter { schedule ->
        schedule.state == ScheduleState.Active && schedule.deadline?.let { it > now } != false && schedule.nextFireAt?.let { it <= now } == true
    }.sortedBy { it.nextFireAt }

    fun nextEnabledDate(): Instant? = all.mapNotNull { schedule ->
        if (!schedule.isEnabled) null
        else if (schedule.state is ScheduleState.Running) schedule.deadline
        else listOfNotNull(schedule.nextFireAt, schedule.deadline).minOrNull()
    }.minOrNull()

    suspend fun claim(id: String, now: Instant = Instant.now()): String {
        val token = UUID.randomUUID().toString().uppercase()
        mutate("claim", id) { all ->
            all.map { schedule ->
                if (schedule.id != id) schedule
                else if (schedule.state != ScheduleState.Active || schedule.deadline?.let { it <= now } == true) throw ScheduleError("That schedule no longer exists.")
                else schedule.copy(state = ScheduleState.Running(token), lastConversationID = null)
            }
        }
        return token
    }

    suspend fun bind(id: String, token: String, conversation: Int, conversationID: String) {
        mutate("conversation", id) { all ->
            all.map { schedule ->
                if (schedule.id != id) schedule
                else if (schedule.state != ScheduleState.Running(token) || conversation in activeRuns) throw ScheduleError("The schedule is invalid.")
                else schedule.copy(lastConversationID = conversationID)
            }
        }
        lock.withLock { activeRuns[conversation] = id to token }
    }

    suspend fun unbind(conversation: Int, token: String) = lock.withLock {
        if (activeRuns[conversation]?.second == token) activeRuns.remove(conversation)
    }

    suspend fun run(conversation: Int): Pair<String, String>? = lock.withLock { activeRuns[conversation] }

    suspend fun complete(id: String, token: String) {
        mutate("conditionMet", id) { all ->
            all.map { schedule ->
                if (schedule.id != id) schedule
                else if (schedule.state != ScheduleState.Running(token) || schedule.condition == null || schedule.deadline?.let { it <= Instant.now() } == true) throw ScheduleError("The schedule is invalid.")
                else schedule.copy(state = ScheduleState.Completed, nextFireAt = null)
            }
        }
    }

    suspend fun record(id: String, token: String, outcome: ScheduleOutcome, conversationID: String?, at: Instant = Instant.now()) {
        mutate("run", id) { all ->
            all.map { schedule ->
                if (schedule.id != id) return@map schedule
                var updated = schedule.copy(
                    lastRunAt = at,
                    lastOutcome = (outcome as? ScheduleOutcome.Failed)?.let { ScheduleOutcome.Failed(it.message.take(MAX_OUTCOME)) } ?: outcome,
                    lastConversationID = conversationID,
                )
                if (schedule.state == ScheduleState.Running(token)) {
                    val next = if (schedule.recurrence is ScheduleRecurrence.Once) null else schedule.recurrence.next(at)
                    updated = updated.copy(nextFireAt = next, state = when {
                        outcome !is ScheduleOutcome.Succeeded -> ScheduleState.Paused
                        next == null -> ScheduleState.Completed
                        else -> ScheduleState.Active
                    })
                }
                if (updated.deadline?.let { it <= at } == true && updated.state != ScheduleState.Completed) updated = updated.copy(state = ScheduleState.Expired, nextFireAt = null)
                updated
            }
        }
    }

    suspend fun expire(now: Instant = Instant.now()) {
        mutate("deadline", "") { all ->
            all.map { if (it.isEnabled && it.deadline?.let { deadline -> deadline <= now } == true) it.copy(state = ScheduleState.Expired, nextFireAt = null) else it }
        }
    }

    companion object {
        const val MAX_COUNT = 100
        const val MAX_PROMPT = 10_000
        const val MAX_OUTCOME = 500
    }
}

internal fun Schedule.result(): JsonElement = buildJsonObject {
    put("id", id)
    put("name", name)
    put("prompt", prompt)
    put("status", status)
    put("enabled", isEnabled)
    put("recurrence", recurrence.summary)
    condition?.let { put("condition", it) }
    deadline?.let { put("deadline", iso(it)) }
    conversationID?.let { put("conversationId", it) }
    nextFireAt?.let { put("nextFireAt", iso(it)) }
    lastRunAt?.let { put("lastRunAt", iso(it)) }
    when (val outcome = lastOutcome) {
        ScheduleOutcome.Succeeded -> put("lastOutcome", "succeeded")
        ScheduleOutcome.Cancelled -> put("lastOutcome", "cancelled")
        is ScheduleOutcome.Failed -> {
            put("lastOutcome", "failed")
            put("lastError", outcome.message)
        }
        null -> Unit
    }
    lastConversationID?.let { put("lastConversationId", it) }
}

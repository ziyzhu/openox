package ai.openox.ox.runtime.conversations

import ai.openox.ox.diagnostics.OxLog
import ai.openox.ox.runtime.LocalHost
import ai.openox.ox.runtime.LocalHost.Ending
import ai.openox.ox.runtime.LocalHost.Session
import ai.openox.ox.runtime.schedules.ScheduleOutcome
import ai.openox.ox.runtime.schedules.ScheduleState
import java.time.Duration
import java.time.Instant
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import ai.openox.ox.android.ScheduleWork
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

internal class ScheduleScheduler(private val host: LocalHost) {
    private var timer: Job? = null
    private var work: Job? = null

    fun refresh() {
        host.scope.launch {
            host.profile.await()
            runCatching { host.schedules.load(); host.schedules.expire() }.onFailure { OxLog.error("schedule.refresh.failed", "message" to it.message) }
            timer?.cancel()
            if (work?.isActive != true && host.schedules.due().isNotEmpty()) {
                work = host.scope.launch { processDue(); refresh() }
                return@launch
            }
            val next = host.schedules.nextEnabledDate() ?: return@launch
            val wait = Duration.between(Instant.now(), next).toMillis().coerceAtLeast(1_000)
            ScheduleWork.enqueue(host.application, wait)
            timer = host.scope.launch {
                delay(wait)
                refresh()
            }
            OxLog.info("schedule.armed", "next" to next.toString(), "waitMs" to wait)
        }
    }

    suspend fun runNow(id: String) {
        host.schedules.fireNow(id)
        refresh()
    }

    suspend fun awaitIdle() {
        work?.join()
    }

    private suspend fun processDue() {
        for (schedule in host.schedules.due()) {
            val current = host.schedules.all.firstOrNull { it.id == schedule.id }?.takeIf { it.state == ScheduleState.Active } ?: continue
            val token = runCatching { host.schedules.claim(current.id) }.getOrElse {
                OxLog.error("schedule.claim.failed", "id" to current.id, "message" to it.message)
                continue
            }
            val (outcome, conversation) = try {
                host.runSchedule(current.id, token)
            } catch (error: CancellationException) {
                throw error
            } catch (error: Exception) {
                ScheduleOutcome.Failed(error.message ?: "The scheduled check failed") to null
            }
            runCatching { host.schedules.record(current.id, token, outcome, conversation) }
                .onFailure { OxLog.error("schedule.record.failed", "id" to current.id, "message" to it.message) }
            OxLog.info("schedule.ran", "id" to current.id, "outcome" to outcome.javaClass.simpleName)
        }
    }
}

private suspend fun LocalHost.runSchedule(id: String, token: String): Pair<ScheduleOutcome, String?> {
    val schedule = schedules.all.first { it.id == id }
    val session: Session = withContext(serial) {
        val target = schedule.conversationID?.let(::number)
        if (target != null) {
            sessions.getOrPut(target) { Session(target) }.also {
                load(it)
                if (it.running) return@withContext null
            }
        } else {
            val created = create(JsonObject(emptyMap())) as JsonObject
            val number = number((created["conversationId"] as kotlinx.serialization.json.JsonPrimitive).content)!!
            sessions.getValue(number).also { child ->
                child.titled = true
                save(child) { put("title", schedule.name.take(LocalHost.TITLE_LENGTH)) }
            }
        }
    } ?: return ScheduleOutcome.Failed("The schedule's conversation is busy. Resume the schedule when it is ready.") to schedule.conversationID
    val conversationID = identifier(session.number)
    if (schedule.services.isNotEmpty()) services.assign(session.number, (services.attached(session.number) + schedule.services).toList())
    schedules.bind(id, token, session.number, conversationID)
    try {
        withContext(serial) { send(session, buildJsonObject { put("text", schedule.expandedIntent) }) }
        while (true) {
            val state = withContext(serial) {
                when {
                    session.prompt != null -> ScheduleOutcome.Failed("The schedule needs attention in Ox.")
                    session.running || session.queue.isNotEmpty() -> null
                    session.ending is Ending.Stopped -> ScheduleOutcome.Cancelled
                    session.ending is Ending.Failed -> ScheduleOutcome.Failed((session.ending as Ending.Failed).message)
                    else -> ScheduleOutcome.Succeeded
                }
            }
            if (state != null) return state to conversationID
            delay(POLL_MS)
        }
    } finally {
        schedules.unbind(session.number, token)
    }
}

private const val POLL_MS = 250L

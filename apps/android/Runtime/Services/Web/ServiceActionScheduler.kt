package ai.openox.ox.runtime.services.web

import ai.openox.ox.diagnostics.OxLog
import ai.openox.ox.runtime.vm.OxFunctionError
import java.util.UUID
import kotlin.coroutines.cancellation.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Job
import kotlinx.coroutines.launch

class ServiceActionScheduler internal constructor(private val pages: BrowserPages) {
    class PresentationLease internal constructor(val page: BrowserSession, val id: String, private val scheduler: ServiceActionScheduler) {
        val isActive: Boolean get() = scheduler.isReserved(page, id)

        fun release() = scheduler.release(page, id)
    }

    enum class WorkKind { Invocation, Navigation, Presentation }

    private class ScheduledAction(val name: String, blocking: Boolean, val kind: WorkKind) {
        val id: String = UUID.randomUUID().toString().take(8)
        val blocking = blocking || kind != WorkKind.Invocation
        val submittedAt = System.currentTimeMillis()
        var expectedGeneration: Int? = null
        var job: Job? = null
        var perform: (suspend (BrowserSession) -> Unit)? = null
        var fail: ((Throwable) -> Unit)? = null
    }

    private sealed interface Occupancy {
        data object Idle : Occupancy
        class Shared(val running: Map<String, ScheduledAction>) : Occupancy
        class Blocking(val action: ScheduledAction) : Occupancy

        val actions: List<ScheduledAction>
            get() = when (this) {
                Idle -> emptyList()
                is Shared -> running.values.toList()
                is Blocking -> listOf(action)
            }

        fun start(action: ScheduledAction, blocking: Boolean): Occupancy = when {
            this == Idle && blocking -> Blocking(action)
            this == Idle -> Shared(mapOf(action.id to action))
            this is Shared && !blocking -> Shared(running + (action.id to action))
            else -> error("invalid service action occupancy transition")
        }

        fun finish(id: String): Occupancy? = when (this) {
            Idle -> null
            is Blocking -> if (action.id == id) Idle else null
            is Shared -> if (id in running) (running - id).takeIf { it.isNotEmpty() }?.let(::Shared) ?: Idle else null
        }
    }

    private class PageQueue(val page: BrowserSession) {
        val pending = ArrayDeque<ScheduledAction>()
        var occupancy: Occupancy = Occupancy.Idle
        var reservation: String? = null

        val isIdle: Boolean get() = pending.isEmpty() && occupancy == Occupancy.Idle && reservation == null
    }

    private val queues = HashMap<String, PageQueue>()

    suspend fun <T> schedule(
        page: BrowserSession,
        name: String,
        blocking: Boolean = false,
        kind: WorkKind = WorkKind.Invocation,
        operation: suspend (BrowserSession) -> T,
    ): T {
        val scheduled = ScheduledAction(name, blocking, kind)
        if (kind == WorkKind.Invocation) scheduled.expectedGeneration = page.navigationGeneration
        if (!page.isOpen) throw EvalError.notReady()
        requireNoPresentation(page)
        if (page.navigationPhase is NavigationPhase.Unavailable && kind == WorkKind.Invocation) throw EvalError.notReady()
        val queue = queues.getOrPut(page.id) { PageQueue(page) }
        val result = CompletableDeferred<T>()
        scheduled.fail = { result.completeExceptionally(it) }
        scheduled.perform = { current ->
            try {
                result.complete(operation(current))
            } catch (error: Throwable) {
                result.completeExceptionally(error)
                if (error is CancellationException) throw error
            }
        }
        queue.pending.addLast(scheduled)
        OxLog.info("ServiceActionScheduler", "outcome" to "queued", "id" to scheduled.id, "name" to name, "page" to page.logLabel, "phase" to page.navigationPhase.logLabel, "active" to queue.occupancy.actions.size, "pending" to queue.pending.size)
        pump(queue)
        return try {
            result.await()
        } catch (error: CancellationException) {
            cancel(scheduled.id, page)
            throw error
        }
    }

    suspend fun reserveForPresentation(page: BrowserSession, allowUnready: Boolean = false): PresentationLease? {
        if (!page.isReady && !allowUnready) return null
        return schedule(page, "ox.web.browser.showPage", kind = WorkKind.Presentation) { current ->
            val queue = queues[current.id] ?: throw EvalError.contextInvalidated()
            val id = UUID.randomUUID().toString()
            queue.reservation = id
            OxLog.info("ServiceActionScheduler", "outcome" to "presentation-reserved", "page" to current.logLabel)
            PresentationLease(current, id, this)
        }
    }

    private fun isReserved(page: BrowserSession, id: String): Boolean = queues[page.id]?.reservation == id

    private fun release(page: BrowserSession, reservation: String) {
        val queue = queues[page.id]?.takeIf { it.reservation == reservation } ?: return
        queue.reservation = null
        page.lastActiveAt = System.currentTimeMillis()
        OxLog.info("ServiceActionScheduler", "outcome" to "presentation-released", "page" to page.logLabel)
        advance(page)
    }

    fun requireNoPresentation(page: BrowserSession) {
        if (queues[page.id]?.reservation != null) {
            throw OxFunctionError("page_awaiting_user", "The page is awaiting user interaction. Await the pending interaction's Done or Cancel result before using this page.")
        }
    }

    fun isIdle(page: BrowserSession): Boolean = queues[page.id]?.isIdle ?: true

    fun activeInvocationCount(page: BrowserSession): Int = queues[page.id]?.occupancy?.actions?.count { it.kind == WorkKind.Invocation } ?: 0

    fun queuedInvocationCount(page: BrowserSession): Int = queues[page.id]?.pending?.count { it.kind == WorkKind.Invocation } ?: 0

    fun advance(page: BrowserSession) {
        queues[page.id]?.let(::pump)
    }

    fun failPending(page: BrowserSession, error: Throwable) {
        val queue = queues[page.id] ?: return
        val pending = queue.pending.toList()
        queue.pending.clear()
        pending.forEach { it.fail?.invoke(error) }
        if (pending.isNotEmpty()) OxLog.info("ServiceActionScheduler", error, "outcome" to "queue-failed", "page" to page.logLabel, "count" to pending.size)
    }

    fun discard(page: BrowserSession, error: Throwable) {
        val queue = queues[page.id] ?: return
        failPending(page, error)
        queues.remove(page.id)
        queue.occupancy.actions.forEach { action ->
            action.fail?.invoke(error)
            action.job?.cancel()
        }
        queue.occupancy = Occupancy.Idle
    }

    private fun pump(queue: PageQueue) {
        val first = queue.pending.firstOrNull() ?: return
        if (queue.reservation != null) return
        if (!queue.page.isReady && first.kind == WorkKind.Invocation) return
        when (queue.page.navigationPhase) {
            NavigationPhase.Ready, is NavigationPhase.Unavailable -> Unit
            else -> if (first.kind != WorkKind.Presentation) return
        }
        if (first.blocking) {
            if (queue.occupancy == Occupancy.Idle) start(queue.pending.removeFirst(), queue, blocking = true)
            return
        }
        while (queue.occupancy !is Occupancy.Blocking) {
            if (queue.pending.firstOrNull()?.blocking != false) break
            start(queue.pending.removeFirst(), queue, blocking = false)
        }
    }

    private fun start(action: ScheduledAction, queue: PageQueue, blocking: Boolean) {
        queue.page.lastActiveAt = System.currentTimeMillis()
        queue.occupancy = queue.occupancy.start(action, blocking)
        OxLog.info("ServiceActionScheduler", "outcome" to "admitted", "id" to action.id, "name" to action.name, "page" to queue.page.logLabel, "blocking" to blocking, "waitMs" to System.currentTimeMillis() - action.submittedAt, "active" to queue.occupancy.actions.size, "pending" to queue.pending.size)
        action.job = pages.scope.launch {
            val expected = action.expectedGeneration
            if (expected != null && queue.page.navigationGeneration != expected) {
                action.fail?.invoke(EvalError.contextInvalidated())
            } else {
                try {
                    action.perform?.invoke(queue.page)
                } catch (_: CancellationException) {
                    action.fail?.invoke(CancellationException("cancelled"))
                }
            }
            finish(action, queue)
        }
    }

    private fun finish(action: ScheduledAction, queue: PageQueue) {
        queue.occupancy = queue.occupancy.finish(action.id) ?: return
        queue.page.lastActiveAt = System.currentTimeMillis()
        action.job = null
        OxLog.info("ServiceActionScheduler", "outcome" to "released", "id" to action.id, "name" to action.name, "page" to queue.page.logLabel, "active" to queue.occupancy.actions.size, "pending" to queue.pending.size)
        advance(queue.page)
    }

    private fun cancel(id: String, page: BrowserSession) {
        val queue = queues[page.id] ?: return
        val pending = queue.pending.firstOrNull { it.id == id }
        if (pending != null) {
            queue.pending.remove(pending)
            pending.fail?.invoke(CancellationException("cancelled"))
            OxLog.info("ServiceActionScheduler", "outcome" to "cancelled", "id" to id, "page" to page.logLabel, "state" to "pending")
            advance(page)
            return
        }
        queue.occupancy.actions.firstOrNull { it.id == id }?.let { action ->
            action.fail?.invoke(CancellationException("cancelled"))
            action.job?.cancel()
            OxLog.info("ServiceActionScheduler", "outcome" to "cancelled", "id" to id, "page" to page.logLabel, "state" to "active")
        }
    }
}

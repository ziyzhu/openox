package ai.openox.ox.runtime.profile

import kotlinx.coroutines.CompletableDeferred

class ProfileRepositorySaveGate {
    private sealed interface State {
        data object Open : State
        data class Held(val entered: Boolean, val waiters: List<CompletableDeferred<Unit>>) : State
    }

    private var state: State = State.Open

    val isEntered: Boolean get() = synchronized(this) { (state as? State.Held)?.entered == true }

    fun hold() = synchronized(this) {
        if (state == State.Open) state = State.Held(entered = false, waiters = emptyList())
    }

    fun release() {
        val waiters = synchronized(this) {
            val held = state as? State.Held
            state = State.Open
            held?.waiters.orEmpty()
        }
        waiters.forEach { it.complete(Unit) }
    }

    suspend fun pass() {
        val waiter = synchronized(this) {
            val held = state as? State.Held ?: return
            CompletableDeferred<Unit>().also { state = State.Held(entered = true, waiters = held.waiters + it) }
        }
        waiter.await()
    }

    companion object {
        val debug = ProfileRepositorySaveGate()
    }
}

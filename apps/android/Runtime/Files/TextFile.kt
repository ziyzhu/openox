package ai.openox.ox.runtime.files

import ai.openox.ox.diagnostics.OxLog
import ai.openox.ox.runtime.LocalHost
import ai.openox.ox.runtime.durable.AgentRuntimeException
import ai.openox.ox.runtime.profile.readTextFile
import ai.openox.ox.runtime.profile.writeTextFile
import kotlin.coroutines.cancellation.CancellationException
import kotlin.coroutines.coroutineContext
import kotlinx.coroutines.Job
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch

class TextFile(val name: String, private val host: LocalHost, private val fallback: () -> String) {
    private sealed interface State {
        val failure: Throwable?

        data class Pending(val scope: String, override val failure: Throwable?) : State
        data class Ready(val scope: String, val revision: Long, val operation: Long) : State {
            override val failure: Throwable? get() = null
        }
        data class Failed(val scope: String, override val failure: Throwable) : State
    }

    private val value = MutableStateFlow("")
    val content: StateFlow<String> = value.asStateFlow()
    private var state: State = State.Pending(host.profileId, null)
    private var revision = 0L
    private var operationID = 0L
    private var operation: Job? = null

    init {
        reload()
    }

    private val scope: String get() = host.profileId

    val isLoaded: Boolean
        get() = synchronized(this) { (state as? State.Ready)?.let { it.scope == scope && it.revision == revision && it.operation == operationID } == true }

    val errorMessage: String? get() = synchronized(this) { state.failure?.message }

    var text: String
        get() = value.value
        set(newValue) {
            synchronized(this) {
                value.value = newValue
                revision += 1
            }
            write()
        }

    fun reload() {
        val scope = scope
        val expectedRevision = synchronized(this) { revision }
        enqueue(scope) { operationID ->
            try {
                val loaded = host.readTextFile(name) ?: fallback().also { seed ->
                    host.writeTextFile(seed, name)
                    OxLog.info("TextFile.seed", "name" to name, "profile" to scope, "bytes" to seed.toByteArray().size)
                }
                synchronized(this) {
                    if (this.scope != scope || revision != expectedRevision) return@enqueue
                    val changed = value.value != loaded
                    if (changed) value.value = loaded
                    state = State.Ready(scope, expectedRevision, operationID)
                    OxLog.info("TextFile.reload", "name" to name, "profile" to scope, "bytes" to loaded.toByteArray().size, "changed" to changed)
                }
            } catch (error: CancellationException) {
                throw error
            } catch (error: Exception) {
                synchronized(this) { if (this.scope == scope) state = State.Failed(scope, error) }
                OxLog.error("TextFile.read", error, "name" to name, "profile" to scope)
            }
        }
    }

    suspend fun waitUntilCurrent() {
        val expectedScope = scope
        coroutineContext.ensureActive()
        while (true) {
            val (current, expectedOperation) = synchronized(this) { operation to operationID }
            current ?: break
            current.join()
            coroutineContext.ensureActive()
            if (expectedOperation == synchronized(this) { operationID }) break
        }
        if (scope != expectedScope) throw AgentRuntimeException("Profile changed while waiting for its document: $name")
        synchronized(this) { state.failure }?.let { throw it }
        if (!isLoaded) throw AgentRuntimeException("Profile document is not current: $name; reload it")
    }

    private fun write() {
        val scope = scope
        val (text, expectedRevision) = synchronized(this) { value.value to revision }
        enqueue(scope) { operationID ->
            try {
                host.writeTextFile(text, name)
                synchronized(this) { if (this.scope == scope && revision == expectedRevision) state = State.Ready(scope, expectedRevision, operationID) }
                OxLog.info("TextFile.write", "name" to name, "profile" to scope, "bytes" to text.toByteArray().size)
            } catch (error: CancellationException) {
                throw error
            } catch (error: Exception) {
                synchronized(this) { if (this.scope == scope) state = State.Failed(scope, error) }
                OxLog.error("TextFile.write", error, "name" to name, "profile" to scope)
            }
        }
    }

    private fun enqueue(scope: String, work: suspend (Long) -> Unit) = synchronized(this) {
        val previous = operation
        operationID += 1
        val current = operationID
        state = State.Pending(scope, state.failure)
        operation = host.scope.launch {
            previous?.join()
            work(current)
        }
    }
}

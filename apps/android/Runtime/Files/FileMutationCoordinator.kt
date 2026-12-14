package ai.openox.ox.runtime.files

import kotlin.coroutines.coroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock

class FileMutationCoordinator private constructor() {
    private val locks = mutableMapOf<String, Pair<Mutex, Int>>()

    suspend fun <T> perform(key: String, operation: suspend () -> T): T {
        val mutex = acquire(key)
        try {
            return mutex.withLock {
                coroutineContext.ensureActive()
                operation().also { coroutineContext.ensureActive() }
            }
        } finally {
            release(key)
        }
    }

    private fun acquire(key: String): Mutex = synchronized(locks) {
        val (mutex, users) = locks[key] ?: (Mutex() to 0)
        locks[key] = mutex to users + 1
        mutex
    }

    private fun release(key: String) = synchronized(locks) {
        val (mutex, users) = locks[key] ?: return@synchronized
        if (users <= 1) locks.remove(key) else locks[key] = mutex to users - 1
    }

    companion object {
        val shared = FileMutationCoordinator()
    }
}

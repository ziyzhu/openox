package ai.openox.ox.runtime.services.web

import ai.openox.ox.diagnostics.OxLog
import kotlin.coroutines.cancellation.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull

class ServiceAccess {
    enum class AccessPolicy(val rawValue: String) { Cached("cached"), Current("current") }

    sealed interface Auth {
        data object NotRequired : Auth
        data class Observed(val loginState: String) : Auth
        data class Unavailable(val error: String) : Auth

        val logLabel: String
            get() = when (this) {
                NotRequired -> "notRequired"
                is Observed -> "observed:$loginState"
                is Unavailable -> "unavailable"
            }
    }

    private class Checked(val auth: Auth, val at: Long)

    private val mutex = Mutex()
    private val checked = HashMap<String, Checked>()
    private val running = HashMap<String, CompletableDeferred<Auth>>()

    suspend fun check(domain: String, policy: AccessPolicy, reason: String, read: suspend () -> Auth): Auth {
        val (task, owner) = mutex.withLock {
            running[domain]?.let {
                OxLog.info("Service.access", "outcome" to "joined", "domain" to domain, "reason" to reason)
                return@withLock it to false
            }
            checked[domain]?.takeIf { policy == AccessPolicy.Cached && isFresh(it) }?.let {
                OxLog.info("Service.access", "outcome" to "cached", "domain" to domain, "reason" to reason, "auth" to it.auth.logLabel)
                return it.auth
            }
            CompletableDeferred<Auth>().also { running[domain] = it } to true
        }
        if (!owner) return task.await()
        val started = System.currentTimeMillis()
        OxLog.info("Service.access", "outcome" to "start", "domain" to domain, "reason" to reason, "policy" to policy.rawValue)
        val next = try {
            read()
        } catch (error: Exception) {
            mutex.withLock {
                running.remove(domain)
                if (error !is CancellationException) checked[domain] = Checked(Auth.Unavailable(error.message ?: "Access check failed"), System.currentTimeMillis())
            }
            task.completeExceptionally(error)
            if (error !is CancellationException) OxLog.warning("Service.access", error, "outcome" to "unavailable", "domain" to domain, "reason" to reason)
            throw error
        }
        mutex.withLock {
            checked[domain] = Checked(next, System.currentTimeMillis())
            running.remove(domain)
        }
        task.complete(next)
        OxLog.info("Service.access", "outcome" to "done", "domain" to domain, "reason" to reason, "auth" to next.logLabel, "ms" to System.currentTimeMillis() - started)
        return next
    }

    private fun isFresh(entry: Checked): Boolean {
        val age = System.currentTimeMillis() - entry.at
        return if (entry.auth is Auth.Unavailable) age < UNAVAILABLE_RETRY_MS else age < MAX_AGE_MS
    }

    companion object {
        private const val MAX_AGE_MS = 30 * 60 * 1_000L
        private const val UNAVAILABLE_RETRY_MS = 30 * 1_000L
    }
}

suspend fun BrowserPages.clearWebData(domain: String) = withContext(Dispatchers.Main.immediate) {
    val started = System.currentTimeMillis()
    OxLog.info("Service.clearWebData", "outcome" to "start", "domain" to domain)
    websiteData.clear(domain) { site ->
        val pages = store.sessions.filter { page -> page.url?.toHttpUrlOrNull()?.host?.let(ServiceWebsiteDataCoordinator::site) == site || page.serviceDomains.any { ServiceWebsiteDataCoordinator.site(it) == site } }
        pages.forEach { close(it, EvalError.contextInvalidated()) }
    }
    OxLog.info("Service.clearWebData", "outcome" to "done", "domain" to domain, "ms" to System.currentTimeMillis() - started)
}

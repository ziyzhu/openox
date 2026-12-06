package ai.openox.ox.runtime.credentials

import ai.openox.ox.diagnostics.OxLog
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap

/** One-time sensitive values from ox.user.input, held in memory for their conversation only, as iOS SecretInputs. */
object SecretInputs {
    const val PREFIX = "ox.input."

    data class Entry(val scope: Int, val serviceID: String, val value: String)

    private val entries = ConcurrentHashMap<String, Entry>()

    fun add(value: String, serviceID: String, scope: Int): String {
        val key = PREFIX + UUID.randomUUID().toString().lowercase()
        entries[key] = Entry(scope, serviceID, value)
        OxLog.info("secretInputs.add", "scope" to scope, "serviceID" to serviceID, "count" to entries.size)
        return key
    }

    fun entry(key: String): Entry? = entries[key]

    fun clear(scope: Int) {
        val before = entries.size
        entries.entries.removeIf { it.value.scope == scope }
        if (entries.size != before) OxLog.info("secretInputs.clear", "scope" to scope, "removed" to before - entries.size)
    }
}

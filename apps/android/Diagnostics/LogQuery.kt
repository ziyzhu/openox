package ai.openox.ox.diagnostics

import java.time.Instant
import java.time.OffsetDateTime

class LogQuery(level: String?, val category: String?, val query: String?, since: String?) {
    val level: LogLevel = LogLevel.named(level ?: "debug") ?: throw IllegalArgumentException("Invalid log level")
    val since: Instant? = since?.let {
        runCatching { OffsetDateTime.parse(it).toInstant() }.getOrNull()
            ?: throw IllegalArgumentException("Log since filter must be an ISO 8601 timestamp with a time zone")
    }

    init {
        require(category == null || category.length in 1..80) { "Invalid log filter: category" }
        require(query == null || query.length in 1..200) { "Invalid log filter: query" }
    }

    fun matches(entry: LogEntry): Boolean =
        entry.level >= level &&
            (category == null || category == entry.category) &&
            (since == null || !entry.date.isBefore(since)) &&
            (query == null || entry.message.contains(query, ignoreCase = true) || entry.category.contains(query, ignoreCase = true))
}

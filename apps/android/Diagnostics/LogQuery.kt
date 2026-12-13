package ai.openox.ox.diagnostics

import java.time.Instant
import java.time.OffsetDateTime

class LogQuery(
    level: String?,
    val category: String?,
    val query: String?,
    since: String?,
    val correlation: LogCorrelation = LogCorrelation(),
) {
    val level: LogLevel = LogLevel.named(level ?: "debug") ?: throw IllegalArgumentException("Invalid log level")
    val since: Instant? = since?.let {
        runCatching { OffsetDateTime.parse(it).toInstant() }.getOrNull()
            ?: throw IllegalArgumentException("Log since filter must be an ISO 8601 timestamp with a time zone")
    }

    init {
        require(category == null || category.length in 1..80) { "Invalid log filter: category" }
        require(query == null || query.length in 1..200) { "Invalid log filter: query" }
        require(listOf(correlation.launch, correlation.conversation, correlation.request).all { it == null || it.length in 1..64 }) { "Invalid log filter: correlation" }
    }

    fun matches(entry: LogEntry): Boolean =
        entry.level >= level &&
            (category == null || category == entry.category) &&
            (since == null || !entry.date.isBefore(since)) &&
            matches(correlation.launch, entry.correlation.launch, entry) &&
            matches(correlation.conversation, entry.correlation.conversation, entry) &&
            matches(correlation.request, entry.correlation.request, entry) &&
            (query == null || entry.matches(query))

    private fun matches(expected: String?, actual: String?, entry: LogEntry): Boolean =
        expected == null || actual.equals(expected, ignoreCase = true) || entry.message.contains(expected, ignoreCase = true)
}

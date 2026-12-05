package ai.openox.ox.platform.models

import java.time.Instant
import java.time.OffsetDateTime
import java.time.format.DateTimeFormatter
import java.time.temporal.ChronoUnit

object ISODate {
    fun parse(string: String): Instant? = runCatching { OffsetDateTime.parse(string, DateTimeFormatter.ISO_OFFSET_DATE_TIME).toInstant() }.getOrNull()

    fun string(date: Instant): String = date.truncatedTo(ChronoUnit.SECONDS).toString()
}

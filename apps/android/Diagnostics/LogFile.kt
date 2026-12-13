package ai.openox.ox.diagnostics

import java.io.File
import java.nio.file.Files
import java.nio.file.attribute.BasicFileAttributes
import java.security.MessageDigest
import java.time.Instant
import java.util.Base64
import java.util.concurrent.Executors
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json

data class LogEntry(
    val id: Long,
    val date: Instant,
    val level: LogLevel,
    val category: String,
    val thread: String,
    val location: String,
    val message: String,
    val correlation: LogCorrelation = LogCorrelation(),
    val error: LogError? = null,
) {
    fun matches(needle: String): Boolean =
        message.contains(needle, ignoreCase = true) || category.contains(needle, ignoreCase = true) ||
            correlation.matches(needle) || error?.summary?.contains(needle, ignoreCase = true) == true
}

enum class LogLevel(val label: String) {
    Debug("debug"), Info("info"), Warning("warning"), Error("error");

    companion object {
        fun named(name: String): LogLevel? = entries.firstOrNull { it.label == name }
    }
}

object LogFile {
    private const val MAX_BYTES = 10L * 1024 * 1024
    private const val COMPACT_BYTES = 5 * 1024 * 1024
    private const val MAX_LIMIT = 2_000
    private const val MAX_CURSOR = 2_048
    private const val INACTIVE_CAPACITY = 2_000
    private val queue = Executors.newSingleThreadExecutor { task -> Thread(task, "ox-logfile").apply { isDaemon = true } }
    private val json = Json { ignoreUnknownKeys = true }

    @Volatile
    private var file: File? = null

    @Serializable
    private data class Line(
        val ts: String, val level: String, val category: String, val thread: String, val loc: String, val msg: String,
        val launch: String? = null, val conversation: String? = null, val submission: String? = null, val turn: String? = null,
        val request: String? = null, val error: LogError? = null,
    )

    @Serializable
    private data class Filters(
        val level: String, val category: String?, val query: String?, val since: String?,
        val launch: String?, val conversation: String?, val request: String?,
    )

    @Serializable
    private data class Cursor(val version: Int, val file: String, val before: Int, val anchor: String, val filters: String)

    class Page(val entries: List<LogEntry>, val nextCursor: String?)

    class ReadError(message: String) : Exception(message)

    private val pending = ArrayDeque<String>()
    private var droppedWhileInactive = 0

    fun activate(destination: File) {
        queue.submit {
            file = destination
            if (droppedWhileInactive > 0) {
                pending.addFirst(marker("LogFile.inactiveOverflow dropped=$droppedWhileInactive capacity=$INACTIVE_CAPACITY", pending.firstOrNull()))
                droppedWhileInactive = 0
            }
            if (pending.isNotEmpty()) write(destination, pending.joinToString("") { it + "\n" })
            pending.clear()
        }.get()
    }

    private fun marker(message: String, before: String? = null): String {
        val ts = before?.let { runCatching { json.decodeFromString(Line.serializer(), it).ts }.getOrNull() } ?: Instant.now().toString()
        return json.encodeToString(Line.serializer(), Line(ts, LogLevel.Warning.label, "LogFile", "logfile", "[LogFile.kt]", message, launch = OxLog.launchID))
    }

    fun flush() {
        queue.submit {}.get()
    }

    fun append(entry: LogEntry) {
        val correlation = entry.correlation
        val line = json.encodeToString(Line.serializer(), Line(
            entry.date.toString(), entry.level.label, entry.category, entry.thread, entry.location, entry.message,
            correlation.launch, correlation.conversation, correlation.submission, correlation.turn, correlation.request, entry.error,
        ))
        queue.execute {
            val target = file
            if (target == null) {
                pending.addLast(line)
                if (pending.size > INACTIVE_CAPACITY) {
                    pending.removeFirst()
                    droppedWhileInactive += 1
                }
            } else {
                write(target, line + "\n")
            }
        }
    }

    private fun write(target: File, text: String) {
        runCatching {
            target.parentFile?.mkdirs()
            target.appendText(text)
            if (target.length() > MAX_BYTES) compact(target)
        }
    }

    fun page(limit: Int = MAX_LIMIT, cursor: String? = null, query: LogQuery): Page = queue.submit<Page> {
        if (limit !in 1..MAX_LIMIT) throw ReadError("Log page limit must be an integer from 1 to 2000.")
        val target = file
        val data = target?.takeIf { it.exists() }?.readBytes() ?: ByteArray(0)
        if (data.isEmpty()) {
            if (cursor != null) throw ReadError("Log cursor expired after compaction or file replacement. Start a new log read.")
            return@submit Page(emptyList(), null)
        }
        val identity = digest(target!!.canonicalPath.toByteArray()) + ":" + Files.readAttributes(target.toPath(), BasicFileAttributes::class.java).fileKey()
        val filters = digest(json.encodeToString(Filters.serializer(), Filters(
            query.level.label, query.category, query.query, query.since?.toString(),
            query.correlation.launch, query.correlation.conversation, query.correlation.request,
        )).toByteArray())
        var before = data.size
        if (cursor != null) {
            val token = runCatching {
                require(cursor.length <= MAX_CURSOR)
                json.decodeFromString(Cursor.serializer(), String(Base64.getDecoder().decode(cursor)))
            }.getOrNull()?.takeIf { it.version == 1 && it.filters == filters } ?: throw ReadError("Invalid log cursor or changed filters. Start a new log read.")
            if (token.file != identity || token.before !in 0 until data.size || (token.before != 0 && data[token.before - 1] != NEWLINE) || token.anchor != digest(lineAt(data, token.before))) {
                throw ReadError("Log cursor expired after compaction or file replacement. Start a new log read.")
            }
            before = token.before
        }
        val entries = mutableListOf<LogEntry>()
        var hasMore = false
        var end = before
        while (end > 0) {
            var start = end - 1
            while (start > 0 && data[start - 1] != NEWLINE) start--
            val entry = entry(data, start, end)
            end = start
            if (entry == null || !query.matches(entry)) continue
            if (entries.size == limit) {
                hasMore = true
                break
            }
            entries += entry
        }
        val next = entries.lastOrNull()?.takeIf { hasMore }?.let { oldest ->
            val offset = (oldest.id - 1).toInt()
            Base64.getEncoder().encodeToString(json.encodeToString(Cursor.serializer(), Cursor(1, identity, offset, digest(lineAt(data, offset)), filters)).toByteArray())
        }
        Page(entries.reversed(), next)
    }.get()

    private fun entry(data: ByteArray, start: Int, end: Int): LogEntry? {
        val stop = if (end > start && data[end - 1] == NEWLINE) end - 1 else end
        if (stop <= start) return null
        val line = runCatching { json.decodeFromString(Line.serializer(), String(data, start, stop - start)) }.getOrNull() ?: return null
        val date = runCatching { Instant.parse(line.ts) }.getOrNull() ?: return null
        val level = LogLevel.named(line.level) ?: return null
        val correlation = LogCorrelation(line.launch, line.conversation, line.submission, line.turn, line.request)
        return LogEntry(start + 1L, date, level, line.category, line.thread, line.loc, line.msg, correlation, line.error)
    }

    private fun lineAt(data: ByteArray, offset: Int): ByteArray {
        var end = offset
        while (end < data.size && data[end] != NEWLINE) end++
        return data.copyOfRange(offset, end)
    }

    private fun compact(target: File) {
        val data = target.readBytes()
        val cut = data.size - COMPACT_BYTES
        var start = cut
        while (start < data.size && data[start] != NEWLINE) start++
        val kept = data.copyOfRange(minOf(start + 1, data.size), data.size)
        val oldest = String(kept.copyOfRange(0, kept.indexOf(NEWLINE).takeIf { it >= 0 } ?: kept.size))
        val marker = marker("LogFile.compacted droppedBytes=${data.size - kept.size} keptBytes=${kept.size}", oldest)
        target.writeBytes((marker + "\n").toByteArray() + kept)
    }

    private fun digest(data: ByteArray): String = Base64.getEncoder().encodeToString(MessageDigest.getInstance("SHA-256").digest(data))

    private const val NEWLINE = '\n'.code.toByte()
}

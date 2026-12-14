package ai.openox.ox.diagnostics

import ai.openox.ox.BuildConfig
import android.util.Log
import java.io.File
import java.time.Instant
import java.util.UUID
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicBoolean
import kotlin.coroutines.CoroutineContext
import kotlinx.coroutines.ThreadContextElement
import kotlinx.coroutines.withContext
import kotlinx.serialization.Serializable

/** Correlation carried with the current coroutine or thread, as iOS LogContext task locals. */
object LogContext {
    private val current = ThreadLocal<LogCorrelation?>()

    val correlation: LogCorrelation get() = (current.get() ?: LogCorrelation()).copy(launch = OxLog.launchID)

    suspend fun <T> withConversation(conversation: String?, block: suspend () -> T): T = with({ it.copy(conversation = conversation) }, block)

    suspend fun <T> withTurn(turn: String?, block: suspend () -> T): T = with({ it.copy(turn = turn) }, block)

    suspend fun <T> withRequest(request: LogRequest?, block: suspend () -> T): T = with({ it.copy(request = request?.activeID) }, block)

    private suspend fun <T> with(change: (LogCorrelation) -> LogCorrelation, block: suspend () -> T): T =
        withContext(Element(change(current.get() ?: LogCorrelation()))) { block() }

    private class Element(val value: LogCorrelation) : ThreadContextElement<LogCorrelation?> {
        companion object Key : CoroutineContext.Key<Element>
        override val key: CoroutineContext.Key<Element> get() = Key
        override fun updateThreadContext(context: CoroutineContext): LogCorrelation? = current.get().also { current.set(value) }
        override fun restoreThreadContext(context: CoroutineContext, oldState: LogCorrelation?) = current.set(oldState)
    }
}

class LogRequest(val id: String) {
    private val active = AtomicBoolean(true)
    val activeID: String? get() = if (active.get()) id else null
    fun finish() = active.set(false)
}

@Serializable
data class LogCorrelation(
    val launch: String? = null,
    val conversation: String? = null,
    val submission: String? = null,
    val turn: String? = null,
    val request: String? = null,
) {
    val description: String
        get() = listOf("conversation" to conversation, "submission" to submission, "turn" to turn, "request" to request)
            .mapNotNull { (key, value) -> value?.let { "$key=$it" } }.joinToString(" ")

    fun matches(needle: String): Boolean = listOf(launch, conversation, submission, turn, request).any { it?.contains(needle, ignoreCase = true) == true }
}

@Serializable
data class LogError(
    val type: String,
    val domain: String,
    val code: Int,
    val message: String,
    val detail: String? = null,
    val underlying: List<LogError>? = null,
) {
    val summary: String get() = (listOf("$type $domain#$code \"$message\"") + underlying.orEmpty().map { it.summary }).joinToString(" <- ")

    companion object {
        fun of(error: Throwable, depth: Int = 0): LogError {
            val message = LogPrivacy.text(error.message ?: error.javaClass.simpleName, 300)
            val detail = LogPrivacy.text(error.toString(), 600)
            val code = (error as? ai.openox.ox.android.remote.HostError.Rpc)?.code
                ?: (error as? ai.openox.ox.runtime.agent.connection.RemoteAgentError)?.code ?: 0
            val chain = error.cause?.takeIf { depth < 3 && it !== error }?.let { listOf(of(it, depth + 1)) }
            return LogError(error.javaClass.simpleName.ifEmpty { "Throwable" }, error.javaClass.name, code, message, detail.takeIf { it != message }, chain)
        }
    }
}

object OxLog {
    val launchID: String = UUID.randomUUID().toString().take(8).lowercase()
    val launchedAt: Instant = Instant.now()

    private const val TAG = "Ox"
    private const val MAX_BYTES = 512 * 1024L
    private val writer = Executors.newSingleThreadExecutor { task -> Thread(task, "ox-log").apply { isDaemon = true } }
    private val whitespace = Regex("\\s+")

    @Volatile
    private var directory: File? = null

    fun attach(filesDirectory: File) {
        directory = File(filesDirectory, "logs").apply { mkdirs() }
    }

    fun debug(event: String, vararg fields: Pair<String, Any?>) = debug(event, null, *fields)

    fun debug(event: String, error: Throwable?, vararg fields: Pair<String, Any?>) {
        if (!BuildConfig.DEBUG) return
        emit(LogLevel.Debug, event, error, fields) { Log.d(TAG, it) }
    }

    fun info(event: String, vararg fields: Pair<String, Any?>) = info(event, null, *fields)

    fun info(event: String, error: Throwable?, vararg fields: Pair<String, Any?>) {
        emit(LogLevel.Info, event, error, fields) { Log.i(TAG, it) }
    }

    fun warning(event: String, vararg fields: Pair<String, Any?>) = warning(event, null, *fields)

    fun warning(event: String, error: Throwable?, vararg fields: Pair<String, Any?>) {
        emit(LogLevel.Warning, event, error, fields) { Log.w(TAG, it) }
    }

    fun error(event: String, vararg fields: Pair<String, Any?>) = error(event, null, *fields)

    fun error(event: String, error: Throwable?, vararg fields: Pair<String, Any?>) {
        emit(LogLevel.Error, event, error, fields) { Log.e(TAG, it) }
    }

    fun export(): File? {
        val target = directory ?: return null
        return writer.submit<File?> {
            val files = listOf(File(target, PREVIOUS), File(target, CURRENT)).filter { it.exists() }
            if (files.isEmpty()) return@submit null
            File(target, EXPORT).apply {
                outputStream().use { output -> files.forEach { file -> file.inputStream().use { it.copyTo(output) } } }
            }
        }.get()
    }

    private inline fun emit(level: LogLevel, event: String, error: Throwable?, fields: Array<out Pair<String, Any?>>, system: (String) -> Unit) {
        val correlation = LogContext.correlation
        val failure = error?.let { LogError.of(it) }
        val message = line(event, fields)
        val rendered = listOf(correlation.description, message, failure?.let { "error=${it.summary}" }.orEmpty()).filter { it.isNotEmpty() }.joinToString(" ")
        system(rendered)
        persist(level, event, message, rendered, correlation, failure)
    }

    private fun persist(level: LogLevel, event: String, message: String, line: String, correlation: LogCorrelation, error: LogError?) {
        val time = Instant.now()
        LogFile.append(LogEntry(0, time, level, event.substringBefore('.'), Thread.currentThread().name, "", message, correlation, error))
        val target = directory ?: return
        writer.execute {
            runCatching {
                val current = File(target, CURRENT)
                if (current.length() > MAX_BYTES) {
                    val previous = File(target, PREVIOUS)
                    previous.delete()
                    current.renameTo(previous)
                }
                current.appendText("$time ${level.label} $line\n")
            }.onFailure { Log.w(TAG, "log.persist.failed message=${it.message}") }
        }
    }

    private fun line(event: String, fields: Array<out Pair<String, Any?>>): String =
        buildString {
            append(event)
            for ((key, value) in fields) {
                append(' ').append(key).append('=').append(value.toString().replace(whitespace, " "))
            }
        }.let { LogPrivacy.text(it, MAX_LINE) }

    private const val MAX_LINE = 4_096
    private const val CURRENT = "ox.log"
    private const val PREVIOUS = "ox.1.log"
    private const val EXPORT = "ox-logs.txt"
}

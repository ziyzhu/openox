package ai.openox.ox.runtime.conversations

import ai.openox.ox.diagnostics.OxLog
import java.io.File
import java.util.UUID

/** Output size limits for execute results, as iOS JavaScriptOutputLimits. */
object JavaScriptOutputLimits {
    const val MAX_OUTPUT_TOKENS = 10_000
    const val CHARACTERS_PER_TOKEN = 4

    fun tokens(characters: Int) = (characters + CHARACTERS_PER_TOKEN - 1) / CHARACTERS_PER_TOKEN

    /** The head and tail kept when output exceeds the budget, split on whole UTF-16 characters; null when it fits. */
    fun excerpt(text: String): Pair<String, String>? {
        val budget = MAX_OUTPUT_TOKENS * CHARACTERS_PER_TOKEN
        if (text.length <= budget) return null
        val headEnd = (budget / 2).let { if (text[it - 1].isHighSurrogate()) it - 1 else it }
        val tailStart = (text.length - (budget - budget / 2)).let { if (text[it].isLowSurrogate()) it + 1 else it }
        return text.substring(0, headEnd) to text.substring(tailStart)
    }
}

/** Full outputs of truncated executions under tmp/, oldest evicted past 32 MiB, as iOS JavaScriptOutputStore. */
class JavaScriptOutputStore(private val directory: File) {
    private val saved = ArrayDeque<Pair<String, Int>>()

    @Synchronized
    fun save(text: String): String {
        val data = text.toByteArray()
        if (data.size > MAX_BYTES) throw IllegalStateException("Output exceeds the 32 MiB output storage limit.")
        while (saved.sumOf { it.second } + data.size > MAX_BYTES && saved.isNotEmpty()) {
            val (name, bytes) = saved.removeFirst()
            File(directory, name).delete()
            OxLog.info("output.evict", "name" to name, "bytes" to bytes, "incomingBytes" to data.size)
        }
        directory.mkdirs()
        val name = "output-${UUID.randomUUID().toString().take(8)}.txt"
        File(directory, name).writeBytes(data)
        saved.addLast(name to data.size)
        return "tmp/$name"
    }

    private companion object {
        const val MAX_BYTES = 32 * 1024 * 1024
    }
}

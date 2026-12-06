package ai.openox.ox.runtime.conversations

import ai.openox.ox.runtime.vm.ExecutionOutput

/**
 * The execute tool's model-facing result text, as iOS ConversationTool.modelOutput: a "Script completed|failed"
 * header with wall time, the returned value, console lines in <console_output>, and any script error.
 */
object ConversationTool {
    fun output(result: ExecutionOutput, wallTimeMs: Long, redact: (String) -> String): String {
        val items = mutableListOf<String>()
        result.logs.lastOrNull { it.level == ExecutionOutput.RESULT }?.let { items += redact(it.message) }
        val console = result.printed.map { if (it.level == "log") redact(it.message) else "[${it.level}] ${redact(it.message)}" }
        if (console.isNotEmpty()) items += "<console_output>\n${console.joinToString("\n")}\n</console_output>"
        result.failure?.let { items += "Script error:\n${redact(it)}" }
        return items.joinToString("\n")
    }

    fun header(failed: Boolean, wallTimeMs: Long): String =
        "${if (failed) "Script failed" else "Script completed"}\nWall time ${"%.1f".format(java.util.Locale.ROOT, wallTimeMs / 1000.0)} seconds\nOutput:\n"
}

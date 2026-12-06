package ai.openox.ox.runtime.agent

import ai.openox.ox.diagnostics.OxLog
import ai.openox.ox.runtime.vm.JavaScript
import android.content.res.AssetManager
import kotlin.time.Duration.Companion.seconds
import kotlinx.serialization.json.JsonElement

/** Renders model-facing guidance from the shared prompts.js bundle, as iOS ModelPromptRenderer. */
object ModelPromptRenderer {
    enum class Method(val raw: String) {
        ResponseDirective("responseDirective"), RuntimeEvent("runtimeEvent"), FailureReceipt("failureReceipt"),
        OutputTruncation("outputTruncation"), ImageReadGuidance("imageReadGuidance"),
    }

    @Volatile private var source: String? = null

    fun install(assets: AssetManager) {
        if (source == null) source = assets.open("agent/prompts.js").bufferedReader().use { it.readText() }
    }

    suspend fun render(method: Method, input: JsonElement): String {
        val bundle = source ?: throw IllegalStateException("Missing prompts.js; run bun run build:agent before building")
        return try {
            JavaScript.run("ox-prompt-render", 5.seconds, MEMORY_BYTES) { engine ->
                engine.evaluate<Any?>(bundle, "ox-trusted://prompts.js")
                engine.evaluate<String>("String(OxPrompts.${method.raw}($input))", "ox-trusted://render.js")
            }
        } catch (error: Exception) {
            OxLog.error("promptRenderer.failed", "method" to method.raw, "message" to error.message)
            throw error
        }
    }

    private const val MEMORY_BYTES = 16L * 1024 * 1024
}

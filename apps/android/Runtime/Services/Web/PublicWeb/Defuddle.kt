package ai.openox.ox.runtime.services.web.publicweb

import ai.openox.ox.diagnostics.OxLog
import ai.openox.ox.runtime.vm.JavaScript
import com.dokar.quickjs.binding.function
import kotlin.time.Duration.Companion.seconds
import kotlinx.coroutines.CancellationException

/** HTML to Markdown with the bundled web-extraction.js in a timer-free sandbox, as iOS Defuddle. Null on failure. */
object Defuddle {
    private const val MEMORY_BYTES = 256L * 1024 * 1024

    suspend fun markdown(html: String, url: String, bundle: () -> String): String? = try {
        JavaScript.run("ox-extract-js", 20.seconds, MEMORY_BYTES) { engine ->
            engine.function("__oxHtml") { html }
            engine.function("__oxUrl") { url }
            engine.evaluate<Any?>(PRELUDE, "ox-trusted://extract-prelude.js")
            engine.evaluate<Any?>(bundle(), "ox-trusted://web-extraction.js")
            engine.evaluate<String?>(EXTRACT, "ox-trusted://extract.js")?.takeIf { it.isNotBlank() }
        }
    } catch (error: CancellationException) {
        throw error
    } catch (error: Exception) {
        OxLog.warning("web.extract.failed", "message" to error.message?.lineSequence()?.firstOrNull())
        null
    }

    private val PRELUDE = """
        globalThis.setTimeout = globalThis.setInterval = () => { throw new Error('Timers unavailable during HTML extraction'); };
        globalThis.clearTimeout = globalThis.clearInterval = () => {};
        globalThis.atob = value => {
          const table = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
          let output = '', bits = 0, count = 0;
          for (const character of String(value).replace(/=+${'$'}/, '')) {
            const index = table.indexOf(character);
            if (index < 0) continue;
            bits = (bits << 6) | index;
            count += 6;
            if (count >= 8) {
              count -= 8;
              output += String.fromCharCode((bits >> count) & 255);
            }
          }
          return output;
        };
        globalThis.console = { log() {}, warn() {}, error() {}, debug() {}, info() {} };
        globalThis.Intl = { NumberFormat: function () { return { format: value => String(Number(Number(value).toFixed(6))) }; } };
    """.trimIndent()

    private val EXTRACT = """
        await (async () => {
          const result = OxWebExtraction.extract(__oxHtml(), __oxUrl());
          for (let turn = 0; turn < 1000 && !result.settled; turn++) await null;
          return result.settled && !result.error ? result.content : null;
        })()
    """.trimIndent()
}

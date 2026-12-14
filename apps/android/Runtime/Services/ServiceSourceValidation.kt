package ai.openox.ox.runtime.services

import ai.openox.ox.diagnostics.OxLog
import ai.openox.ox.runtime.vm.JavaScript
import com.dokar.quickjs.binding.function
import kotlin.time.Duration.Companion.seconds
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonArray

object ServiceSourceValidation {
    private const val MEMORY_BYTES = 128L * 1024 * 1024

    suspend fun validateInstaller(source: String, manifest: JsonObject, validator: String): List<String> = try {
        JavaScript.run("ox-validate-js", 20.seconds, MEMORY_BYTES) { engine ->
            engine.function("__oxManifest") { manifest.toString() }
            engine.function("__oxSource") { source }
            engine.evaluate<Any?>(validator, "ox-trusted://service-validation.js")
            Json.parseToJsonElement(engine.evaluate<String>(CHECK, "ox-trusted://validate.js")).jsonArray.mapNotNull { (it as? JsonPrimitive)?.contentOrNull }
        }.also { errors -> if (errors.isNotEmpty()) OxLog.info("ServiceSourceValidation.rejected", "method" to "inspectInstaller", "errors" to errors.size) }
    } catch (error: kotlinx.coroutines.CancellationException) {
        throw error
    } catch (error: Exception) {
        OxLog.error("ServiceSourceValidation.failed", error, "method" to "inspectInstaller")
        listOf("validation could not run: ${error.message?.lineSequence()?.firstOrNull()}")
    }

    private val CHECK = """
        (() => {
          const manifest = JSON.parse(__oxManifest());
          const problems = [];
          const collect = run => {
            try { problems.push(...run()); } catch (error) { problems.push(String(error && error.message || error)); }
          };
          collect(() => OxServiceValidation.validateManifest(manifest));
          if (!problems.length) collect(() => OxServiceValidation.inspectInstaller(__oxSource(), manifest));
          return JSON.stringify(problems);
        })()
    """.trimIndent()
}

package ai.openox.ox.runtime.agent.modeladapters

import ai.openox.ox.diagnostics.OxLog
import ai.openox.ox.runtime.modelproviders.ModelDefinition
import ai.openox.ox.runtime.modelproviders.WireProtocol
import kotlinx.serialization.json.JsonObject

/** One rewrite of the messages sent to a model, as iOS ModelAdapter. */
interface ModelAdapter {
    val id: String
    /** The rewritten messages, or null when unchanged. */
    fun transform(messages: List<JsonObject>, model: ModelDefinition): List<JsonObject>?
}

/** Runs the adapters before every native model call, as iOS ModelAdapterPipeline. */
object ModelAdapterPipeline {
    fun transform(messages: List<JsonObject>, model: ModelDefinition, wireProtocol: WireProtocol?): List<JsonObject> {
        var transformed = messages
        for (adapter in listOf(ToolExchangeAdapter(), FileReferenceAdapter(wireProtocol))) {
            val next = runCatching { adapter.transform(transformed, model) }.getOrElse {
                OxLog.error("modelAdapter.failed", "adapter" to adapter.id, "model" to model.id, "message" to it.message)
                return transformed
            } ?: continue
            transformed = next
            OxLog.info("modelAdapter.transformed", "adapter" to adapter.id, "model" to model.id, "messages" to next.size)
        }
        return transformed
    }
}

package ai.openox.ox.runtime.agent

import ai.openox.ox.runtime.modelproviders.ModelDefinition
import kotlinx.serialization.json.JsonObject

/** A model call's messages and model before they are sent, as iOS TransformContextRequest. */
data class TransformContextRequest(val messages: List<JsonObject>, val model: ModelDefinition)

/** Rewrites a model call's messages, as iOS TransformContextHook; Android runs ModelAdapterPipeline here. */
typealias TransformContextHook = suspend (TransformContextRequest) -> List<JsonObject>

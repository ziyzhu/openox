package ai.openox.ox.runtime.vm

import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject

/** What an execution calls back into for each ox.* function, as iOS OxFunctionBridge; OxTools implements it. */
interface OxFunctionBridge {
    suspend fun call(conversation: Int, name: String, arguments: JsonObject, budget: ExecutionBudget): JsonElement
}

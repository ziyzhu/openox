package ai.openox.ox.runtime.agent.tools

import kotlinx.serialization.json.JsonObject

/** How the harness runs a turn's tool calls, as iOS AgentToolExecutionMode. */
enum class AgentToolExecutionMode(val raw: String) { Sequential("sequential"), Parallel("parallel") }

/** A model-callable tool's schema and executor, as iOS AgentTool. Android's one tool is Ox's execute. */
interface AgentTool {
    val name: String
    val description: String
    val parameters: JsonObject
    val strict: Boolean get() = true
    val executionMode: AgentToolExecutionMode get() = AgentToolExecutionMode.Sequential
    suspend fun execute(toolCallId: String, args: JsonObject): JsonObject
}

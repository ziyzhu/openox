package ai.openox.ox.runtime.conversations

import ai.openox.ox.runtime.LocalHost
import ai.openox.ox.runtime.LocalHost.Session
import ai.openox.ox.runtime.agent.configuration
import ai.openox.ox.runtime.agent.tools.AgentTool
import ai.openox.ox.runtime.agent.tools.AgentToolExecutionMode
import ai.openox.ox.runtime.vm.ToolCatalog
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.put

internal suspend fun LocalHost.agentConfiguration(session: Session): JsonObject {
    val catalog = catalog.await()
    val tools = agentTools(session)
    return JsonObject(configuration(session.choice, catalog) + mapOf(
        "toolExecutionMode" to JsonPrimitive(AgentToolExecutionMode.Parallel.raw),
        "tools" to JsonArray(tools.map { tool ->
            buildJsonObject {
                put("name", tool.name)
                put("description", tool.description)
                put("parameters", tool.parameters)
                put("executionMode", tool.executionMode.raw)
            }
        }),
    ))
}

internal suspend fun LocalHost.agentTools(session: Session): List<AgentTool> {
    val catalog = catalog.await()
    val oxTools = tools.await()
    val execute = object : AgentTool {
        override val name = ToolCatalog.EXECUTE
        override val description = (catalog.tool["description"] as? JsonPrimitive)?.contentOrNull.orEmpty()
        override val parameters = catalog.tool["parameters"] as? JsonObject ?: JsonObject(emptyMap())
        override suspend fun execute(toolCallId: String, args: JsonObject) = oxTools.execute(session.number, args)
    }
    if (session.agentRoute is AgentRoute.Remote) return listOf(execute)
    return listOf(execute) + FileTool.Operation.entries.map { operation ->
        FileTool(operation, catalog) { name, arguments -> oxTools.fileSystemOperation(session.number, name, arguments) }
    }
}

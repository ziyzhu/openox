package ai.openox.ox.runtime.agent.tools

import ai.openox.ox.diagnostics.OxLog
import ai.openox.ox.platform.models.JSONSchemaValidator
import kotlinx.coroutines.CancellationException
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.addJsonObject
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

/** Validates a tool call's arguments against its schema, runs it with hooks, and shapes its result, as iOS AgentToolExecutor. */
object AgentToolExecutor {
    suspend fun execute(
        tool: AgentTool?,
        callId: String,
        name: String,
        arguments: JsonObject,
        before: BeforeToolCallHook? = null,
        after: AfterToolCallHook? = null,
    ): JsonObject {
        if (tool == null) {
            OxLog.error("executeTool.unknown", "tool" to name, "id" to callId)
            return errorResult("Tool $name not found")
        }
        val definitions = (tool.parameters["\$defs"] as? JsonObject).orEmpty()
        val violations = JSONSchemaValidator.validate(arguments, tool.parameters, definitions)
        if (violations.isNotEmpty()) {
            val detail = violations.joinToString("; ") { "${it.path} ${it.message}" }
            OxLog.warning("executeTool.invalidArguments", "tool" to name, "id" to callId, "detail" to detail.take(500))
            return errorResult("Invalid arguments for $name: $detail")
        }
        val call = buildJsonObject {
            put("id", callId)
            put("name", name)
            put("arguments", arguments)
        }
        before?.invoke(call)?.takeIf { it.block }?.let { return errorResult(it.reason ?: "Tool execution was blocked") }
        val result = try {
            tool.execute(callId, arguments)
        } catch (error: CancellationException) {
            throw error
        } catch (error: Exception) {
            OxLog.error("executeTool.threw", "tool" to name, "id" to callId, "message" to error.message)
            errorResult(error.message ?: "The tool failed")
        }
        val changed = after?.invoke(call, result) ?: return result
        return JsonObject(result + listOfNotNull(
            changed.content?.let { "content" to it },
            changed.isError?.let { "isError" to JsonPrimitive(it) },
            changed.terminate?.let { "terminate" to JsonPrimitive(it) },
        ))
    }

    fun errorResult(text: String) = buildJsonObject {
        put("content", buildJsonArray { addJsonObject { put("type", "text"); put("text", text) } })
        put("isError", true)
    }

}

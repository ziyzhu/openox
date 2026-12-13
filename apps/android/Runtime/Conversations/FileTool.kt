package ai.openox.ox.runtime.conversations

import ai.openox.ox.diagnostics.LogPrivacy
import ai.openox.ox.diagnostics.OxLog
import ai.openox.ox.runtime.agent.tools.AgentTool
import ai.openox.ox.runtime.agent.tools.AgentToolExecutionMode
import ai.openox.ox.runtime.vm.OxFunctionError
import ai.openox.ox.runtime.vm.ToolCatalog
import kotlinx.coroutines.CancellationException
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.addJsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonArray

internal class FileTool(
    private val operation: Operation,
    catalog: ToolCatalog,
    private val run: suspend (name: String, arguments: JsonObject) -> JsonElement,
) : AgentTool {
    enum class Operation(val raw: String) {
        Read("read"),
        Write("write"),
        Edit("edit");

        val functionName: String get() = "ox.fs.$raw"
    }

    override val name: String = operation.raw
    override val description: String = (catalog.guidance["tool.${operation.raw}"] as? JsonPrimitive)?.contentOrNull.orEmpty()
    override val parameters: JsonObject = parameters(operation, catalog)
    override val executionMode: AgentToolExecutionMode = if (operation == Operation.Read) AgentToolExecutionMode.Parallel else AgentToolExecutionMode.Sequential

    override suspend fun execute(toolCallId: String, args: JsonObject): JsonObject {
        val fields = JsonObject(args.filterValues { it !is JsonNull })
        OxLog.info("tool.${operation.raw}", "id" to toolCallId, "path" to LogPrivacy.text(fields.text("path").orEmpty(), 200))
        return try {
            output(run(operation.functionName, fields) as? JsonObject ?: JsonObject(emptyMap()), fields)
        } catch (error: CancellationException) {
            throw error
        } catch (error: OxFunctionError) {
            result(error.message.orEmpty(), isError = true)
        }
    }

    private fun output(page: JsonObject, arguments: JsonObject): JsonObject {
        val path = arguments.text("path").orEmpty()
        return when (operation) {
            Operation.Write -> result("Successfully wrote to $path.")
            Operation.Edit -> result("Successfully replaced ${(arguments["edits"] as? JsonArray)?.size ?: 0} block(s) in $path.")
            Operation.Read -> {
                val mimeType = page.text("mimeType")
                val data = page.text("data")
                if (page.text("type") == "image" && mimeType != null && data != null) return result(page.text("note") ?: path, image = mimeType to data)
                page.text("unsupported")?.let { return result(it) }
                val hints = (page["diagnostics"] as? JsonArray).orEmpty().mapNotNull { ((it as? JsonObject)?.text("message"))?.let { message -> "[$message]" } }.toMutableList()
                (page["nextOffset"] as? JsonPrimitive)?.intOrNull?.let { hints += "[More lines in file. Use offset=$it to continue.]" }
                (page["nextByteOffset"] as? JsonPrimitive)?.intOrNull?.let { hints += "[More bytes in file. Use byteOffset=$it to continue.]" }
                val text = page.text("text").orEmpty()
                result(if (hints.isEmpty()) text else text + "\n\n" + hints.joinToString("\n"))
            }
        }
    }

    private fun result(text: String, isError: Boolean = false, image: Pair<String, String>? = null) = buildJsonObject {
        putJsonArray("content") {
            addJsonObject {
                put("type", "text")
                put("text", text)
            }
            image?.let { (mimeType, data) ->
                addJsonObject {
                    put("type", "image")
                    put("mimeType", mimeType)
                    put("data", data)
                }
            }
        }
        put("isError", isError)
    }

    private companion object {
        fun parameters(operation: Operation, catalog: ToolCatalog): JsonObject {
            val schema = (catalog.schemas[operation.functionName] as? JsonObject)?.get("inputSchema") as? JsonObject
                ?: throw IllegalStateException("Missing filesystem schema for ${operation.raw}")
            if (operation != Operation.Write) return schema
            val properties = (schema["properties"] as? JsonObject).orEmpty() - "base64"
            return JsonObject(schema + mapOf(
                "properties" to JsonObject(properties),
                "required" to buildJsonArrayOf("purpose", "path", "content"),
            ))
        }

        fun buildJsonArrayOf(vararg values: String) = JsonArray(values.map(::JsonPrimitive))

        fun JsonObject.text(key: String): String? = (this[key] as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull
    }
}

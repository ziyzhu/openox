package ai.openox.ox.runtime.durable

import ai.openox.ox.diagnostics.OxLog
import ai.openox.ox.runtime.LocalHost
import ai.openox.ox.runtime.LocalHost.Companion.MOCK
import ai.openox.ox.runtime.agent.llm.ModelRequest
import ai.openox.ox.runtime.agent.llm.providers.MockModel
import ai.openox.ox.runtime.agent.llm.providers.chatgpt.ChatGptFailure
import ai.openox.ox.runtime.conversations.definition
import ai.openox.ox.runtime.conversations.identifier
import ai.openox.ox.runtime.conversations.receive
import ai.openox.ox.runtime.durable.AgentRuntime
import ai.openox.ox.runtime.durable.AgentRuntimeException
import ai.openox.ox.runtime.vm.ToolCatalog
import android.content.Context
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.intOrNull

/** Native capabilities the durable agent calls back into: models, tools, files and agent events, as iOS DurableAgentHost. */
internal suspend fun LocalHost.native(method: String, params: JsonObject, stream: (JsonElement) -> Unit): JsonElement {
    if (method == "fileBackend") return files.perform(params)
    val number = (params["conversationID"] as? JsonPrimitive)?.intOrNull ?: throw AgentRuntimeException("Native conversation is not attached")
    return when (method) {
        "agentEvents" -> {
            val session = sessions[number]
            if (session != null) (params["events"] as? JsonArray).orEmpty().forEach { receive(session, it as JsonObject) }
            JsonNull
        }
        "nativeModel" -> {
            val choice = sessions[number]?.choice ?: MOCK
            val messages = (params["messages"] as? JsonArray).orEmpty().filterIsInstance<JsonObject>()
            withContext(Dispatchers.Default) {
                if (choice.isMock) {
                    val system = params.text("systemPrompt").orEmpty()
                    val messageText = messages.joinToString("") { it.toString() }
                    OxLog.info("mock.prompt", "conversation" to number, "systemChars" to system.length, "pinnedLanguage" to ("Always reply in " in system || "Always reply in " in messageText))
                    MockModel.stream(number, messages, stream, system)
                } else {
                    val entry = providers.entry(choice.providerId) ?: throw AgentRuntimeException("${choice.providerId} is no longer configured")
                    val model = definition(choice) ?: throw AgentRuntimeException("${choice.modelId} is no longer available")
                    @Suppress("NAME_SHADOWING")
                    val messages = ai.openox.ox.runtime.agent.modeladapters.ModelAdapterPipeline.transform(messages, model, entry.definition.api)
                    val credential = try {
                        providers.credential(choice.providerId)
                    } catch (error: ChatGptFailure) {
                        null.also { OxLog.warning("localHost.credential.unavailable", "provider" to choice.providerId, "message" to error.message) }
                    }
                    transports.stream(
                        ModelRequest(
                            number, entry.definition, model, credential, identifier(number), choice.effort, params.text("systemPrompt").orEmpty(), messages,
                            (params["tools"] as? JsonArray).orEmpty().filterIsInstance<JsonObject>(),
                            ((params["streamOptions"] as? JsonObject)?.get("maxTokens") as? JsonPrimitive)?.intOrNull?.takeIf { it > 0 },
                        ),
                        stream,
                    )
                }
            }
            JsonNull
        }
        "nativeTool" -> {
            val catalog = catalog.await()
            val oxTools = tools.await()
            val execute = object : ai.openox.ox.runtime.agent.tools.AgentTool {
                override val name = ToolCatalog.EXECUTE
                override val description = catalog.tool.text("description").orEmpty()
                override val parameters = catalog.tool["parameters"] as? JsonObject ?: JsonObject(emptyMap())
                override suspend fun execute(toolCallId: String, args: JsonObject) = oxTools.execute(number, args)
            }
            ai.openox.ox.runtime.agent.tools.AgentToolExecutor.execute(
                execute.takeIf { params.text("name") == it.name }, params.text("callID").orEmpty(), params.text("name").orEmpty(),
                params["arguments"] as? JsonObject ?: JsonObject(emptyMap()),
            )
        }
        else -> throw AgentRuntimeException("Unavailable native capability $method")
    }
}

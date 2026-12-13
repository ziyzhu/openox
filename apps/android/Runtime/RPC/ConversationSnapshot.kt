package ai.openox.ox.runtime.rpc

import ai.openox.ox.runtime.agent.configuration
import ai.openox.ox.runtime.conversations.UserInputField
import kotlinx.serialization.json.addJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.JsonPrimitive
import ai.openox.ox.runtime.LocalHost
import ai.openox.ox.runtime.conversations.completeState
import ai.openox.ox.runtime.LocalHost.Session
import ai.openox.ox.runtime.conversations.blocks
import ai.openox.ox.runtime.conversations.identifier
import ai.openox.ox.runtime.conversations.load
import ai.openox.ox.runtime.conversations.model
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.add
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonArray
import kotlinx.serialization.json.putJsonObject

internal suspend fun LocalHost.snapshot(session: Session): JsonElement {
    completeState(session)
    val catalog = catalog.await()
    val configuration = configuration(session.choice, catalog)
    val prompt = runtime.command(buildJsonObject {
        put("action", "composePrompt")
        put("promptState", configuration["promptState"] ?: JsonObject(emptyMap()))
    }) as? JsonObject
    fun text(key: String) = (prompt?.get(key) as? JsonPrimitive)?.contentOrNull.orEmpty()
    return buildJsonObject {
        putJsonObject("data") {
            put("id", identifier(session.number))
            put("model", model(session.choice))
            put("systemPrompt", text("scaffold"))
            put("renderedSystemPrompt", text("rendered"))
            put("soul", "")
            put("memory", text("memory"))
            putJsonArray("tools") {
                (configuration["tools"] as? JsonArray).orEmpty().filterIsInstance<JsonObject>().forEach { tool ->
                    addJsonObject {
                        put("name", tool["name"] ?: JsonPrimitive(""))
                        put("description", tool["description"] ?: JsonPrimitive(""))
                        put("parameters", tool["parameters"] ?: JsonObject(emptyMap()))
                        put("strict", false)
                    }
                }
            }
            put("messages", JsonArray(session.messages + listOfNotNull(session.live)))
            put("blocks", blocks(session))
            put("isBusy", session.running)
            session.prompt?.let { prompt ->
                putJsonObject("pendingPrompt") {
                    put("id", prompt.id)
                    put("prompt", prompt.text)
                    putJsonArray("options") { prompt.options.forEach { add(it) } }
                    put("allowsCustomAnswer", prompt.allowsCustomAnswer)
                    put("requiresApp", prompt.form?.isSensitive == true)
                    prompt.form?.let { form ->
                        putJsonArray("fields") {
                            form.fields.forEach { field ->
                                addJsonObject {
                                    put("name", field.name)
                                    put("label", field.label)
                                    put("secure", field.storage !is UserInputField.Storage.Plain)
                                    field.prefill?.let { put("prefill", it) }
                                }
                            }
                        }
                        form.link?.let { (url, label) ->
                            putJsonObject("link") {
                                put("url", url)
                                put("label", label)
                            }
                        }
                    }
                }
            }
        }
    }
}

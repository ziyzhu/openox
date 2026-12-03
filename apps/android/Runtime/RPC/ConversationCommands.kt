package ai.openox.ox.runtime.rpc

import ai.openox.ox.runtime.LocalHost
import ai.openox.ox.runtime.LocalHost.Companion.MOCK_TOKENS
import ai.openox.ox.runtime.agent.llm.providers.MockModel
import ai.openox.ox.runtime.conversations.defaultChoice
import ai.openox.ox.runtime.conversations.efforts
import ai.openox.ox.runtime.modelproviders.ModelProviders
import android.content.Context
import android.os.Build
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.add
import kotlinx.serialization.json.addJsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonArray
import kotlinx.serialization.json.putJsonObject

internal suspend fun LocalHost.listProviders(): JsonElement {
    providers.discover()
    val ready = providers.entries.value.filter { it.ready && it.definition.models.isNotEmpty() }
    val default = defaultChoice(ready)
    return buildJsonObject {
        put("region", providers.region)
        putJsonArray("providers") {
            ready.forEach { entry ->
                providerRow(entry.definition.id, entry.definition.name, entry.definition.url) {
                    entry.definition.models.forEach { model ->
                        modelRow(model.id, model.wire, model.name, model.outputTokens, model.contextTokens, efforts(entry.definition, model), entry.definition.api.name)
                    }
                }
            }
            providerRow(MockModel.ID, MockModel.NAME, null) {
                modelRow(MockModel.ID, MockModel.ID, MockModel.NAME, MOCK_TOKENS, MOCK_TOKENS, emptyList(), null)
            }
        }
        putJsonObject("defaultModel") {
            put("providerId", default.providerId)
            put("modelId", default.modelId)
        }
    }
}

context(host: LocalHost)
internal fun kotlinx.serialization.json.JsonArrayBuilder.providerRow(id: String, name: String, endpoint: String?, models: kotlinx.serialization.json.JsonArrayBuilder.() -> Unit) = addJsonObject {
    put("id", id)
    put("displayName", name)
    putJsonArray("regions") { add(host.providers.region) }
    put("supportsTools", true)
    put("reasoningPolicy", "model")
    put("credentialID", id)
    endpoint?.let { put("endpoint", it) }
    putJsonArray("models", models)
}

context(host: LocalHost)
internal fun kotlinx.serialization.json.JsonArrayBuilder.modelRow(id: String, wireId: String, name: String, maxTokens: Int, maxContext: Int, efforts: List<String>, wire: String?) = addJsonObject {
    put("id", id)
    put("providerModelID", wireId)
    put("displayName", name)
    put("maxTokens", maxTokens)
    put("maxContext", maxContext)
    put("supportsTools", true)
    put("reasoning", efforts.isNotEmpty())
    putJsonArray("reasoningEfforts") { efforts.forEach { add(it) } }
    putJsonArray("inputModalities") { add("text") }
    putJsonArray("outputModalities") { add("text") }
    wire?.let { put("wireProtocol", it) }
}

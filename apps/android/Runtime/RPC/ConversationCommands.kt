package ai.openox.ox.runtime.rpc

import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.JsonPrimitive
import ai.openox.ox.diagnostics.LogQuery
import ai.openox.ox.diagnostics.LogFile
import ai.openox.ox.runtime.LocalHost.Companion.INVALID_PARAMS
import ai.openox.ox.android.remote.HostError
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
    providers.refreshStaleModels()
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
                modelRow(MockModel.TEXT_ONLY_ID, MockModel.TEXT_ONLY_ID, MockModel.TEXT_ONLY_NAME, MOCK_TOKENS, MOCK_TOKENS, emptyList(), null)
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

internal fun LocalHost.handleGetLogs(params: JsonObject): JsonElement {
    fun text(key: String) = (params[key] as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull
    val limit = (params["limit"] as? JsonPrimitive)?.intOrNull ?: MAX_LOGS
    val cursor = text("cursor")
    if (limit !in 1..MAX_LOGS || (cursor != null && (cursor.isEmpty() || cursor.length > MAX_CURSOR))) {
        throw HostError.Rpc(INVALID_PARAMS, "logs.list: limit must be 1...2000 and cursor must be a nonempty token.")
    }
    val query = try {
        LogQuery(text("level"), text("category"), text("query"), text("since"), ai.openox.ox.diagnostics.LogCorrelation(launch = text("launch"), conversation = text("conversation"), request = text("request")))
    } catch (error: IllegalArgumentException) {
        throw HostError.Rpc(INVALID_PARAMS, error.message ?: "Invalid log filters")
    }
    val page = try {
        LogFile.page(limit, cursor, query)
    } catch (error: java.util.concurrent.ExecutionException) {
        throw HostError.Rpc(INVALID_PARAMS, error.cause?.message ?: "Could not read logs")
    }
    return buildJsonObject {
        putJsonArray("logs") {
            page.entries.forEach { entry ->
                addJsonObject {
                    put("seq", entry.id)
                    put("time", entry.date.toString())
                    put("level", entry.level.label)
                    put("category", entry.category)
                    put("thread", entry.thread)
                    put("location", entry.location)
                    put("message", entry.message)
                    entry.correlation.launch?.let { put("launch", it) }
                    entry.correlation.conversation?.let { put("conversation", it) }
                    entry.correlation.submission?.let { put("submission", it) }
                    entry.correlation.turn?.let { put("turn", it) }
                    entry.correlation.request?.let { put("request", it) }
                    entry.error?.let { put("error", logJson.encodeToJsonElement(ai.openox.ox.diagnostics.LogError.serializer(), it)) }
                }
            }
        }
        page.nextCursor?.let { put("nextCursor", it) }
        put("hasMore", page.nextCursor != null)
    }
}

private val logJson = kotlinx.serialization.json.Json { explicitNulls = false }
private const val MAX_LOGS = 2_000
private const val MAX_CURSOR = 2_048

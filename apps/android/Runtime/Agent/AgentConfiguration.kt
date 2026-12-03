package ai.openox.ox.runtime.agent

import ai.openox.ox.runtime.LocalHost
import ai.openox.ox.runtime.LocalHost.Choice
import ai.openox.ox.runtime.conversations.definition
import ai.openox.ox.runtime.conversations.deviceContext
import ai.openox.ox.runtime.profile.memory
import ai.openox.ox.runtime.vm.ToolCatalog
import android.content.Context
import java.io.File
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.add
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonArray
import kotlinx.serialization.json.putJsonObject

internal suspend fun LocalHost.configuration(choice: Choice, catalog: ToolCatalog): JsonObject {
    val memory = memory()
    return buildJsonObject {
    val model = definition(choice)
    put("model", choice.modelId)
    putJsonObject("promptState") {
        put("memory", memory)
        put("deviceContext", deviceContext(catalog))
    }
    put("isolatedFiles", false)
    put("providerID", choice.providerId)
    put("thinkingLevel", JsonNull)
    put("nativeReasoningEffort", JsonNull)
    put("contextWindow", model?.contextTokens ?: 200_000)
    put("maxTokens", model?.outputTokens ?: 8_192)
    put("reasoning", false)
    put("systemUpdates", false)
    put("toolExecutionMode", "sequential")
    putJsonArray("tools") { add(catalog.tool) }
    putJsonArray("messages") {}
}
}

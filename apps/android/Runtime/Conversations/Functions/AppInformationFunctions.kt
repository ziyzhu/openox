package ai.openox.ox.runtime.conversations.functions

import ai.openox.ox.diagnostics.OxLog
import ai.openox.ox.runtime.LocalHost
import ai.openox.ox.runtime.LocalHost.Session
import ai.openox.ox.runtime.agent.llm.providers.MockModel
import ai.openox.ox.runtime.conversations.appInformation
import ai.openox.ox.runtime.conversations.chosen
import ai.openox.ox.runtime.conversations.definition
import ai.openox.ox.runtime.conversations.requestModelSelection
import ai.openox.ox.runtime.vm.OxFunctionError
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.put

/** ox.conversation.setModel: verify the selection, then apply it now or after the running reply, as iOS Conversation.setAppModel. */
internal suspend fun LocalHost.setAppModel(session: Session, arguments: JsonObject): JsonElement {
    val selection = arguments["selection"] as? JsonObject ?: throw OxFunctionError("invalid_arguments", "ox.conversation.setModel: an explicit selection is required")
    val provider = selection.text("provider")?.takeIf { it.isNotEmpty() }
    val model = selection.text("model")?.takeIf { it.isNotEmpty() }
    if (provider == null || model == null) throw OxFunctionError("invalid_arguments", "Model selection requires an existing provider and exact model ID")
    val thinking = selection["thinkingLevel"]
    val chosen = runCatching {
        chosen(buildJsonObject {
            put("providerId", provider)
            put("modelId", model)
            (thinking as? JsonPrimitive)?.contentOrNull?.let { put("reasoningEffort", it) }
        })
    }.getOrNull() ?: throw OxFunctionError("invalid_arguments", "Choose an existing provider from ox.provider.list and an exact available model ID from ox.provider.get")
    if (thinking is JsonPrimitive && thinking.contentOrNull != null && chosen.effort != thinking.contentOrNull) {
        throw OxFunctionError("invalid_arguments", "ox.conversation.setModel: $provider/$model does not support thinking level ${thinking.contentOrNull}")
    }
    return withContext(serial) {
        val previous = session.modelChange?.pendingSelection ?: session.choice
        val effort = if (thinking == null && chosen.providerId == previous.providerId && chosen.modelId == previous.modelId) previous.effort else chosen.effort
        val next = chosen.copy(effort = effort)
        val changed = next != previous
        val status = requestModelSelection(session, next)
        OxLog.info("conversation.setModel", "conversation" to session.number, "provider" to next.providerId, "model" to next.modelId, "status" to status, "changed" to changed)
        buildJsonObject {
            put("status", status)
            put("selection", next.appInformation)
            put("changed", changed)
        }
    }
}

/** ox.conversation.model: the conversation's provider, model, thinking level, pending change and authentication, as iOS Conversation.appModel. */
internal fun LocalHost.appModel(session: Session): JsonObject = modelStatus(session)

private fun LocalHost.modelStatus(session: Session): JsonObject {
    val choice = session.choice
    val entry = providers.entry(choice.providerId)
    val method = when {
        choice.isMock -> "none"
        entry?.account == true -> "subscription"
        entry?.definition?.needsKey == false -> "none"
        else -> "apiKey"
    }
    val status = when {
        choice.isMock || method == "none" -> "notRequired"
        entry == null -> "unavailable"
        entry.hasKey -> "ready"
        entry.account -> "signedOut"
        else -> "missingCredential"
    }
    return buildJsonObject {
        put("provider", buildJsonObject {
            put("id", choice.providerId)
            put("name", if (choice.isMock) MockModel.NAME else entry?.definition?.name ?: choice.providerId)
        })
        put("model", buildJsonObject {
            put("id", choice.modelId)
            put("name", if (choice.isMock) MockModel.displayName(choice.modelId) else definition(choice)?.name ?: choice.modelId)
        })
        put("thinkingLevel", choice.effort)
        put("supportsTools", true)
        put("authentication", buildJsonObject {
            put("method", method)
            put("status", status)
            put("settingsPath", "Settings › Model providers")
        })
        put("change", session.modelChange?.appInformation ?: kotlinx.serialization.json.JsonNull)
        put("agent", null as String?)
    }
}

private fun JsonObject.text(key: String): String? = (this[key] as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull

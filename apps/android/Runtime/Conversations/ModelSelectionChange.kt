package ai.openox.ox.runtime.conversations

import ai.openox.ox.android.remote.HostError
import ai.openox.ox.diagnostics.OxLog
import ai.openox.ox.runtime.LocalHost
import ai.openox.ox.runtime.LocalHost.Choice
import ai.openox.ox.runtime.LocalHost.Companion.INVALID_PARAMS
import ai.openox.ox.runtime.LocalHost.Companion.MOCK
import ai.openox.ox.runtime.LocalHost.Session
import ai.openox.ox.runtime.agent.llm.providers.MockModel
import ai.openox.ox.runtime.modelproviders.ModelDefinition
import ai.openox.ox.runtime.modelproviders.ProviderDefinition
import ai.openox.ox.runtime.modelproviders.ProviderEntry
import ai.openox.ox.runtime.modelproviders.WireProtocol
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

/** A requested model change, staged as pending while a reply runs, as iOS ModelSelectionChange. */
internal sealed interface ModelSelectionChange {
    val selection: Choice
    data class Pending(override val selection: Choice) : ModelSelectionChange
    data class Applied(override val selection: Choice) : ModelSelectionChange
    data class Cancelled(override val selection: Choice) : ModelSelectionChange
    data class Failed(override val selection: Choice, val message: String) : ModelSelectionChange

    val status: String get() = when (this) {
        is Pending -> "pending"
        is Applied -> "applied"
        is Cancelled -> "cancelled"
        is Failed -> "failed"
    }

    val pendingSelection: Choice? get() = (this as? Pending)?.selection

    val appInformation: JsonObject get() = buildJsonObject {
        put("status", status)
        put("selection", selection.appInformation)
        put("error", (this@ModelSelectionChange as? Failed)?.message)
    }
}

internal val Choice.appInformation: JsonObject get() = buildJsonObject {
    put("provider", providerId)
    put("model", modelId)
    put("thinkingLevel", effort)
}

/** Applies a model change now, or stages it until the running reply settles, as iOS Conversation.requestModelSelection. */
internal fun LocalHost.requestModelSelection(session: Session, selection: Choice): String {
    if (selection == session.choice) {
        session.modelChange = ModelSelectionChange.Applied(selection)
        return "applied"
    }
    if (session.running) {
        session.modelChange = ModelSelectionChange.Pending(selection)
        OxLog.info("conversation.modelChange.pending", "conversation" to session.number, "provider" to selection.providerId, "model" to selection.modelId)
        return "pending"
    }
    session.choice = selection
    session.modelChange = ModelSelectionChange.Applied(selection)
    remember(session)
    return "applied"
}

/** Applies or cancels a pending change when the reply ends, as iOS Conversation.settleModelSelectionChange. */
internal fun LocalHost.settleModelSelectionChange(session: Session, succeeded: Boolean) {
    val pending = session.modelChange?.pendingSelection ?: return
    if (!succeeded) {
        session.modelChange = ModelSelectionChange.Cancelled(pending)
        OxLog.info("conversation.modelChange.cancelled", "conversation" to session.number)
        return
    }
    session.choice = pending
    session.modelChange = ModelSelectionChange.Applied(pending)
    remember(session)
    OxLog.info("conversation.modelChange.applied", "conversation" to session.number, "provider" to pending.providerId, "model" to pending.modelId)
}

internal fun LocalHost.defaultChoice(ready: List<ProviderEntry>): Choice {
    val saved = providers.defaultModel?.let { Choice(it.first, it.second) }
    fun available(choice: Choice) = ready.any { entry -> entry.definition.id == choice.providerId && entry.definition.models.any { it.id == choice.modelId } }
    return saved?.takeIf(::available) ?: ready.firstOrNull()?.let { Choice(it.definition.id, it.definition.models.first().id) } ?: MOCK
}

internal fun LocalHost.definition(choice: Choice): ModelDefinition? =
    providers.entry(choice.providerId)?.definition?.models?.firstOrNull { it.id == choice.modelId }

internal fun LocalHost.efforts(provider: ProviderDefinition, model: ModelDefinition): List<String> =
    if (provider.api == WireProtocol.Responses || (provider.api == WireProtocol.ChatCompletions && provider.options.reasoningFormat == "reasoning_effort")) model.reasoningEfforts else emptyList()

internal fun LocalHost.chosen(params: JsonObject): Choice? {
    val choice = params.text("providerId")?.let { provider -> params.text("modelId")?.let { Choice(provider, it) } } ?: return null
    if (choice.isMock) return choice.takeIf { it.modelId in setOf(MockModel.ID, MockModel.TEXT_ONLY_ID) } ?: throw HostError.Rpc(INVALID_PARAMS, "unknown model: ${choice.providerId}/${choice.modelId}")
    val provider = providers.entry(choice.providerId)?.takeIf { it.ready }?.definition
    val model = provider?.models?.firstOrNull { it.id == choice.modelId } ?: throw HostError.Rpc(INVALID_PARAMS, "unknown model: ${choice.providerId}/${choice.modelId}")
    return choice.copy(effort = params.text("reasoningEffort")?.takeIf { it in efforts(provider, model) })
}

internal suspend fun LocalHost.setModel(session: Session, params: JsonObject): JsonElement {
    load(session)
    if (session.running) throw HostError.Rpc(INVALID_PARAMS, "Wait for the reply to finish before changing the model")
    session.choice = chosen(params) ?: throw HostError.Rpc(INVALID_PARAMS, "provide a model")
    remember(session)
    OxLog.info("localHost.conversation.model", "conversation" to session.number, "provider" to session.choice.providerId, "model" to session.choice.modelId, "effort" to session.choice.effort)
    return JsonObject(emptyMap())
}

internal fun LocalHost.model(choice: Choice) = buildJsonObject {
    choice.effort?.let { put("reasoningEffort", it) }
    put("id", choice.modelId)
    put("displayName", if (choice.isMock) MockModel.displayName(choice.modelId) else definition(choice)?.name ?: choice.modelId)
}

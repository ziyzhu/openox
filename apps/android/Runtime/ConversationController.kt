package ai.openox.ox.runtime

import ai.openox.ox.android.remote.HostError
import ai.openox.ox.diagnostics.OxLog
import ai.openox.ox.runtime.LocalHost.Companion.INVALID_PARAMS
import ai.openox.ox.runtime.LocalHost.Companion.SETTLE_POLL_MS
import ai.openox.ox.runtime.LocalHost.Ending
import ai.openox.ox.runtime.LocalHost.Session
import ai.openox.ox.runtime.conversations.AgentRoute
import ai.openox.ox.runtime.conversations.ConversationSubmissionOutcome
import ai.openox.ox.runtime.conversations.agentRoute
import ai.openox.ox.runtime.conversations.identifier
import ai.openox.ox.runtime.conversations.send
import ai.openox.ox.runtime.conversations.stopChildren
import ai.openox.ox.runtime.conversations.stopRemote
import ai.openox.ox.runtime.conversations.userFacingError
import ai.openox.ox.runtime.durable.abortSubmission
import ai.openox.ox.runtime.rpc.ProfileProtocol
import kotlinx.coroutines.delay
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

enum class ConversationSendMode { Enqueue, UntilAttention }

data class ConversationSendResult(val conversationID: String, val outcome: Outcome) {
    sealed interface Outcome {
        data object Queued : Outcome
        data class Observed(val outcome: ConversationSubmissionOutcome) : Outcome
    }

    fun json(): JsonObject = buildJsonObject {
        put("conversationId", conversationID)
        when (outcome) {
            Outcome.Queued -> put("outcome", "queued")
            is Outcome.Observed -> {
                put("outcome", outcome.outcome.logLabel)
                when (val observed = outcome.outcome) {
                    is ConversationSubmissionOutcome.Completed -> put("text", observed.text)
                    is ConversationSubmissionOutcome.Failed -> put("error", observed.message)
                    ConversationSubmissionOutcome.Cancelled, ConversationSubmissionOutcome.NeedsAttention -> Unit
                }
            }
        }
    }
}

data class ConversationStopResult(val conversationID: String, val wasRunning: Boolean) {
    fun json(): JsonObject = buildJsonObject {
        put("conversationId", conversationID)
        put("wasRunning", wasRunning)
    }
}

enum class ConversationControlError(val errorDescription: String) {
    MissingText("missing text"),
    StalePrompt("pending prompt not found; inspect the conversation before responding"),
    SecureEntryRequired("enter credentials in Ox, not through conversation responses"),
    InvalidAnswer("provide one of the prompt options or an allowed custom answer");

    fun rpc() = HostError.Rpc(INVALID_PARAMS, errorDescription)
}

internal suspend fun LocalHost.sendText(session: Session, params: JsonObject, mode: ConversationSendMode): ConversationSendResult {
    send(session, params)
    val id = identifier(session.number)
    OxLog.info("ConversationControl.send", "conversation" to session.number, "mode" to mode.name)
    return when (mode) {
        ConversationSendMode.Enqueue -> ConversationSendResult(id, ConversationSendResult.Outcome.Queued)
        ConversationSendMode.UntilAttention -> {
            val outcome = untilAttention(session)
            OxLog.info("ConversationControl.send", "conversation" to session.number, "outcome" to outcome.logLabel)
            ConversationSendResult(id, ConversationSendResult.Outcome.Observed(outcome))
        }
    }
}

private suspend fun LocalHost.untilAttention(session: Session): ConversationSubmissionOutcome {
    while (true) {
        val outcome = withContext(serial) {
            when {
                session.prompt != null -> ConversationSubmissionOutcome.NeedsAttention
                session.running || !session.queue.isEmpty -> null
                else -> when (val ending = session.ending) {
                    Ending.Stopped -> ConversationSubmissionOutcome.Cancelled
                    is Ending.Failed -> ConversationSubmissionOutcome.Failed(userFacingError(ending.message, ending.kind))
                    null -> session.messages.lastOrNull { it.text("role") == "assistant" }.text().let { response ->
                        if (response.isEmpty()) ConversationSubmissionOutcome.Failed("Ox finished without a text response.")
                        else ConversationSubmissionOutcome.Completed(response)
                    }
                }
            }
        }
        if (outcome != null) return outcome
        delay(SETTLE_POLL_MS)
    }
}

internal suspend fun LocalHost.stopConversation(session: Session): ConversationStopResult {
    val wasRunning = session.running
    if (wasRunning) {
        session.queue.drain()
        when (session.agentRoute) {
            is AgentRoute.Remote -> stopRemote(session)
            AgentRoute.Local -> abortSubmission(session)
        }
    }
    stopChildren(session)
    OxLog.info("ConversationControl.stop", "conversation" to session.number, "wasRunning" to wasRunning)
    return ConversationStopResult(identifier(session.number), wasRunning)
}

internal fun LocalHost.respondToPrompt(session: Session, params: JsonObject, fromApp: Boolean): JsonObject {
    val request = runCatching { requests.decodeFromJsonElement(ProfileProtocol.RespondConversationRequest.serializer(), params) }
        .getOrElse { throw ConversationControlError.InvalidAnswer.rpc() }
    val prompt = session.prompt?.takeIf { it.id == request.promptId } ?: throw ConversationControlError.StalePrompt.rpc()
    if (prompt.form?.isSensitive == true && !fromApp) throw ConversationControlError.SecureEntryRequired.rpc()
    if (!prompt.accepts(request.answer)) throw ConversationControlError.InvalidAnswer.rpc()
    prompt.answer.complete(request.answer)
    OxLog.info("ConversationControl.respond", "conversation" to session.number, "prompt" to prompt.id, "form" to (prompt.form != null))
    return buildJsonObject {
        put("conversationId", identifier(session.number))
        put("promptId", prompt.id)
    }
}

private val requests = Json { ignoreUnknownKeys = true }

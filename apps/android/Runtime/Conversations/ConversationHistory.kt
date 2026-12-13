package ai.openox.ox.runtime.conversations

import kotlinx.coroutines.Deferred
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

data class PartialHistory(val older: JsonElement, val storedPreview: String? = null)

sealed interface ConversationHistory {
    data object Complete : ConversationHistory
    data class Partial(val value: PartialHistory) : ConversationHistory
    data class Loading(val value: PartialHistory, val task: Deferred<Unit>) : ConversationHistory

    val partial: PartialHistory?
        get() = when (this) {
            Complete -> null
            is Partial -> value
            is Loading -> value
        }
    val hasOlder: Boolean get() = partial != null

    companion object {
        const val userTurnsPerPage = 5
    }
}

sealed interface ConversationHistoryRequest {
    data object Latest : ConversationHistoryRequest
    data class Older(val older: JsonElement, override val userTurns: Int?) : ConversationHistoryRequest

    val userTurns: Int? get() = ConversationHistory.userTurnsPerPage
    val value: JsonObject
        get() = buildJsonObject {
            userTurns?.let { put("limit", it) }
            if (this@ConversationHistoryRequest is Older) put("older", older)
        }
}

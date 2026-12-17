package ai.openox.ox.runtime.conversations

import ai.openox.ox.runtime.agent.llm.LLMFailureKind
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull

sealed interface ConversationRunOutcome {
    data object Completed : ConversationRunOutcome
    data object Aborted : ConversationRunOutcome
    data class Failed(val message: String, val kind: LLMFailureKind?) : ConversationRunOutcome

    val errorMessage: String? get() = when (this) {
        Completed -> null
        Aborted -> "aborted"
        is Failed -> message
    }

    companion object {
        fun of(receipt: JsonObject?, messages: List<JsonObject>): ConversationRunOutcome {
            val last = messages.lastOrNull()
            return when {
                receipt.text("status") == "done" -> Completed
                receipt.text("reason") == "aborted" -> Aborted
                else -> Failed(
                    receipt.text("detail") ?: last.text("errorMessage") ?: "The reply did not finish",
                    last.text("oxFailureKind")?.let { raw -> LLMFailureKind.entries.firstOrNull { it.raw == raw } },
                )
            }
        }

        private fun JsonObject?.text(key: String): String? = (this?.get(key) as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull
    }
}

fun userFacingError(raw: String, kind: LLMFailureKind?): String {
    if (kind == LLMFailureKind.RateLimited) return "Rate limit reached — your provider's quota is used up for now. Try again later, add credits with your provider, or switch model."
    if (kind == LLMFailureKind.Network) return "Network error — check your connection and try again."
    val trimmed = raw.trim()
    return if (trimmed.length > 240) trimmed.take(240) + "…" else trimmed
}

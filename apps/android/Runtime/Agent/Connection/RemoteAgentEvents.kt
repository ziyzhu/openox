package ai.openox.ox.runtime.agent.connection

import ai.openox.ox.diagnostics.OxLog
import ai.openox.ox.runtime.agent.llm.LLMFailureKind
import ai.openox.ox.runtime.agent.llm.isProviderUsageLimit
import ai.openox.ox.runtime.agent.llm.llmFailureKind
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.put

/**
 * Folds an agent's pi events into the live and finished messages Ox stores, as iOS RemoteAgentEvents: assistant
 * partials stream, finished assistant and tool-result messages are kept in portable form, and agent_settled ends the run.
 */
class RemoteAgentEvents {
    sealed interface Progress {
        data object Running : Progress
        data class Settled(val aborted: Boolean) : Progress
    }

    /** What one event changes: the live partial, a finished message, and whether the run settled. */
    class Change(val live: JsonObject? = null, val finished: JsonObject? = null, val progress: Progress = Progress.Running)

    var lastAssistant: JsonObject? = null
        private set

    fun receive(event: JsonObject): Change = when (event.text("type")) {
        "message_start" -> Change(live = (event["message"] as? JsonObject)?.takeIf { it.text("role") == "assistant" })
        "message_update" -> Change(live = (event["assistantMessageEvent"] as? JsonObject)?.get("partial") as? JsonObject ?: event["message"] as? JsonObject)
        "message_end" -> (event["message"] as? JsonObject)?.takeIf { it.text("role") in setOf("assistant", "toolResult") }?.let { message ->
            if (message.text("role") == "assistant") lastAssistant = message
            Change(finished = portable(message))
        } ?: Change()
        "agent_settled" -> Change(progress = Progress.Settled((event["aborted"] as? JsonPrimitive)?.booleanOrNull == true))
        else -> Change()
    }

    companion object {
        /** Drops pi details and images the host cannot store, as iOS RemoteAgentEvents.portable. */
        fun portable(message: JsonObject): JsonObject {
            val content = (message["content"] as? JsonArray)?.mapNotNull { block ->
                val fields = block as? JsonObject ?: return@mapNotNull null
                when (fields.text("type")) {
                    "text", "thinking", "toolCall" -> fields
                    "image" -> buildJsonObject { put("type", "text"); put("text", "[image]") }
                    else -> null
                }
            }
            return JsonObject(message - "details" + (content?.let { mapOf("content" to JsonArray(it)) } ?: emptyMap()))
        }

        /** The user-facing message for an agent's failed model call, as iOS Conversation.remoteModelFailure. */
        fun modelFailure(assistant: JsonObject, agent: String, provider: String?): String {
            val raw = assistant.text("errorMessage") ?: "The agent's model request failed"
            val status = raw.takeWhile(Char::isDigit).takeIf { it.length == 3 }?.toIntOrNull()
            val detail = providerErrorDetail(raw)
            val kind = llmFailureKind(status, raw)
            val model = assistant.text("model") ?: "The model"
            val usageLimited = isProviderUsageLimit(raw)
            val providerName = provider ?: "its provider"
            OxLog.error("conversation.remote.modelFailed", "kind" to kind.raw, "usageLimit" to usageLimited, "status" to (status ?: 0))
            return when {
                usageLimited -> "$model on $agent has reached its usage limit. Try again after the limit resets, or switch this conversation to another model."
                kind == LLMFailureKind.Authentication -> "$agent couldn't sign in to $providerName: $detail. Log in again on that computer with ox agent login, then retry."
                kind == LLMFailureKind.RateLimited || kind == LLMFailureKind.Network -> raw
                kind == LLMFailureKind.ContextOverflow -> "This conversation is too long for $model on $agent: $detail"
                else -> "$providerName error on $agent: $detail"
            }
        }

        private fun providerErrorDetail(raw: String): String {
            val start = raw.indexOf('{').takeIf { it >= 0 } ?: return raw
            val fields = runCatching { Json.parseToJsonElement(raw.substring(start)) as JsonObject }.getOrNull() ?: return raw
            return (fields["error"] as? JsonObject)?.text("message") ?: fields.text("message") ?: raw
        }

        private fun JsonObject.text(key: String) = (this[key] as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull
    }
}

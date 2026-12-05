package ai.openox.ox.runtime.conversations

import ai.openox.ox.android.remote.HostError
import ai.openox.ox.diagnostics.OxLog
import ai.openox.ox.runtime.LocalHost
import ai.openox.ox.runtime.LocalHost.Companion.ALLOW
import ai.openox.ox.runtime.LocalHost.Companion.DENY
import ai.openox.ox.runtime.LocalHost.Companion.INVALID_PARAMS
import ai.openox.ox.runtime.LocalHost.Prompt
import ai.openox.ox.runtime.LocalHost.Session
import android.content.Context
import java.util.UUID
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

internal suspend fun LocalHost.respond(session: Session, params: JsonObject, fromApp: Boolean = false): JsonElement {
    val prompt = session.prompt?.takeIf { it.id == params.text("promptId") } ?: throw HostError.Rpc(INVALID_PARAMS, "pending prompt not found; inspect the conversation before responding")
    val answer = params.text("answer").orEmpty()
    if (prompt.form?.isSensitive == true && !fromApp) throw HostError.Rpc(INVALID_PARAMS, "enter credentials in Ox, not through conversation responses")
    if (!prompt.accepts(answer)) throw HostError.Rpc(INVALID_PARAMS, "provide one of the prompt options or an allowed custom answer")
    prompt.answer.complete(answer)
    OxLog.info("localHost.prompt.answered", "conversation" to session.number, "allowed" to (answer == ALLOW))
    return buildJsonObject {
        put("conversationId", identifier(session.number))
        put("promptId", prompt.id)
    }
}

internal suspend fun LocalHost.confirm(conversation: Int, text: String): Boolean = ask(conversation, text, listOf(ALLOW, DENY), allowsCustomAnswer = false) == ALLOW

internal suspend fun LocalHost.ask(conversation: Int, text: String, options: List<String>, allowsCustomAnswer: Boolean, form: UserInputForm? = null): String? {
    val prompt = Prompt(UUID.randomUUID().toString().uppercase(), text, CompletableDeferred(), options, allowsCustomAnswer, form)
    withContext(serial) {
        val session = sessions[conversation] ?: return@withContext null
        session.prompt = prompt
        session
    } ?: return null
    OxLog.info("localHost.prompt.asked", "conversation" to conversation, "options" to options.size, "custom" to allowsCustomAnswer)
    return try {
        prompt.answer.await()
    } finally {
        withContext(NonCancellable + serial) { sessions[conversation]?.let { if (it.prompt === prompt) it.prompt = null } }
    }
}

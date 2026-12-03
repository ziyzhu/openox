package ai.openox.ox.runtime.conversations

import ai.openox.ox.android.remote.HostError
import ai.openox.ox.diagnostics.OxLog
import ai.openox.ox.runtime.LocalHost
import ai.openox.ox.runtime.LocalHost.Companion.ALLOW
import ai.openox.ox.runtime.LocalHost.Companion.INVALID_PARAMS
import ai.openox.ox.runtime.LocalHost.Prompt
import ai.openox.ox.runtime.LocalHost.Session
import android.content.Context
import java.util.UUID
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

internal suspend fun LocalHost.respond(session: Session, params: JsonObject): JsonElement {
    val prompt = session.prompt?.takeIf { it.id == params.text("promptId") } ?: throw HostError.Rpc(INVALID_PARAMS, "This question is no longer waiting for an answer")
    val answer = params.text("answer").orEmpty()
    prompt.answer.complete(answer)
    OxLog.info("localHost.prompt.answered", "conversation" to session.number, "allowed" to (answer == ALLOW))
    return buildJsonObject {
        put("conversationId", identifier(session.number))
        put("promptId", prompt.id)
    }
}

internal suspend fun LocalHost.confirm(conversation: Int, text: String): Boolean = withContext(serial) {
    val session = sessions[conversation] ?: return@withContext false
    val prompt = Prompt(UUID.randomUUID().toString().uppercase(), text, CompletableDeferred())
    session.prompt = prompt
    OxLog.info("localHost.prompt.asked", "conversation" to conversation)
    try {
        prompt.answer.await() == ALLOW
    } finally {
        if (session.prompt === prompt) session.prompt = null
    }
}

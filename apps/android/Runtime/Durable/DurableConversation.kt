package ai.openox.ox.runtime.durable

import ai.openox.ox.diagnostics.OxLog
import ai.openox.ox.runtime.LocalHost
import ai.openox.ox.runtime.LocalHost.Companion.MOCK
import ai.openox.ox.runtime.agent.llm.ModelRequest
import ai.openox.ox.runtime.agent.llm.providers.MockModel
import ai.openox.ox.runtime.agent.llm.providers.chatgpt.ChatGptFailure
import ai.openox.ox.runtime.conversations.definition
import ai.openox.ox.runtime.conversations.identifier
import ai.openox.ox.runtime.conversations.receive
import ai.openox.ox.runtime.conversations.turnState
import ai.openox.ox.runtime.agent.configuration
import ai.openox.ox.runtime.vm.ToolCatalog
import android.content.Context
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.addJsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonArray


/** Attaches the conversation's durable agent with the current model and tool configuration, as iOS prepareDurableConversation. */
internal suspend fun LocalHost.prepareDurableConversation(session: LocalHost.Session) {
    runtime.command(buildJsonObject {
        put("action", "attach")
        put("conversationID", session.number)
        put("config", configuration(session.choice, catalog.await()))
    })
}

/** Runs one submission, or continues the last one when [text] is null, and returns the durable receipt and messages, as iOS submit. */
internal suspend fun LocalHost.submit(session: LocalHost.Session, text: String?, attachments: List<String>): JsonObject =
    runtime.command(buildJsonObject {
        put("action", if (text == null) "continue" else "run")
        put("conversationID", session.number)
        put("requestID", java.util.UUID.randomUUID().toString())
        put("turnState", turnState(session.number, catalog.await()))
        if (text != null) putJsonArray("content") {
            addJsonObject {
                put("type", "text")
                put("text", text)
            }
            attachments.forEach { path ->
                addJsonObject {
                    put("type", "text")
                    put("text", "[Attachment: /$path]")
                }
            }
        }
    }) as JsonObject

/** Aborts the running submission, as iOS SubmissionCancellation. */
internal suspend fun LocalHost.abortSubmission(session: LocalHost.Session) {
    runtime.command(buildJsonObject {
        put("action", "abort")
        put("conversationID", session.number)
    })
}

package ai.openox.ox.runtime.conversations

import ai.openox.ox.android.remote.HostError
import ai.openox.ox.diagnostics.OxLog
import ai.openox.ox.runtime.LocalHost
import ai.openox.ox.runtime.LocalHost.Companion.INVALID_PARAMS
import ai.openox.ox.runtime.LocalHost.Companion.SETTLE_POLL_MS
import ai.openox.ox.runtime.LocalHost.Companion.TITLE_LENGTH
import ai.openox.ox.runtime.LocalHost.Ending
import ai.openox.ox.runtime.LocalHost.Queued
import ai.openox.ox.runtime.LocalHost.Run
import ai.openox.ox.runtime.LocalHost.Session
import ai.openox.ox.runtime.agent.configuration
import android.content.Context
import java.util.UUID
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.add
import kotlinx.serialization.json.addJsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonArray

internal suspend fun LocalHost.settle(queued: JsonObject): JsonElement {
    val id = queued.text("conversationId") ?: return queued
    while (true) {
        val outcome = withContext(serial) {
            val session = sessions[number(id) ?: return@withContext null] ?: return@withContext null
            when {
                session.prompt != null -> buildJsonObject {
                    put("conversationId", id)
                    put("outcome", "needsAttention")
                }
                session.running || session.queue.isNotEmpty() -> null
                else -> buildJsonObject {
                    put("conversationId", id)
                    when (val ending = session.ending) {
                        Ending.Stopped -> put("outcome", "cancelled")
                        is Ending.Failed -> {
                            put("outcome", "failed")
                            put("error", ending.message)
                        }
                        null -> {
                            put("outcome", "completed")
                            put("text", session.messages.lastOrNull { it.text("role") == "assistant" }.text())
                        }
                    }
                }
            }
        }
        if (outcome != null) return outcome
        delay(SETTLE_POLL_MS)
    }
}

internal suspend fun LocalHost.send(session: Session, params: JsonObject): JsonElement {
    val text = params.text("text").orEmpty()
    if ((params["attachments"] as? JsonArray).orEmpty().isNotEmpty() || params["skill"] is JsonPrimitive) {
        throw HostError.Rpc(INVALID_PARAMS, "Attachments and skills are not available on this device yet")
    }
    if (text.isBlank()) throw HostError.Rpc(INVALID_PARAMS, "provide a message")
    load(session)
    if (session.running) {
        session.queue += Queued(UUID.randomUUID().toString().uppercase(), text)
    } else {
        start(session, text)
    }
    OxLog.info("localHost.send", "conversation" to session.number, "chars" to text.length, "queued" to session.queue.size)
    return buildJsonObject {
        put("conversationId", identifier(session.number))
        put("outcome", "queued")
    }
}

internal suspend fun LocalHost.start(session: Session, text: String?) {
    session.ending = null
    session.interrupted = null
    session.streamed = null
    if (session.messages.isEmpty() && text != null) save(session) { put("title", text.lineSequence().first().take(TITLE_LENGTH)) }
    session.run = Run.Active(scope.launch { run(session, text) })
}

internal suspend fun LocalHost.run(session: Session, text: String?) {
    val started = System.nanoTime()
    var outcome = "failed"
    try {
        runtime.command(buildJsonObject {
            put("action", "attach")
            put("conversationID", session.number)
            put("config", configuration(session.choice, catalog.await()))
        })
        val result = runtime.command(buildJsonObject {
            put("action", if (text == null) "continue" else "run")
            put("conversationID", session.number)
            put("requestID", UUID.randomUUID().toString())
            put("turnState", turnState(session.number, catalog.await()))
            if (text != null) putJsonArray("content") {
                addJsonObject {
                    put("type", "text")
                    put("text", text)
                }
            }
        }) as JsonObject
        val receipt = result["receipt"] as? JsonObject
        session.messages = conversational(result["messages"])
        outcome = receipt?.text("status") ?: "unknown"
        session.ending = when {
            outcome == "done" -> null
            receipt?.text("reason") == "aborted" -> Ending.Stopped
            else -> Ending.Failed(receipt?.text("detail") ?: session.messages.lastOrNull()?.text("errorMessage") ?: "The reply did not finish")
        }
    } catch (error: CancellationException) {
        throw error
    } catch (error: Exception) {
        session.ending = Ending.Failed(error.message?.lineSequence()?.firstOrNull() ?: "The reply failed")
    } finally {
        session.interrupted = (session.live ?: session.streamed)?.takeIf { session.ending is Ending.Stopped && it.text().isNotEmpty() }
        session.live = null
        session.run = Run.Idle
        OxLog.info("localHost.run.finished", "conversation" to session.number, "outcome" to outcome, "durationMs" to (System.nanoTime() - started) / 1_000_000)
    }
    val next = session.queue.firstOrNull() ?: return
    if (session.ending != null) return
    session.queue = session.queue.drop(1)
    start(session, next.text)
}

internal suspend fun LocalHost.stop(session: Session): JsonElement {
    val running = session.running
    if (running) {
        session.queue = emptyList()
        runtime.command(buildJsonObject {
            put("action", "abort")
            put("conversationID", session.number)
        })
    }
    OxLog.info("localHost.stop", "conversation" to session.number, "wasRunning" to running)
    return buildJsonObject {
        put("conversationId", identifier(session.number))
        put("wasRunning", running)
    }
}

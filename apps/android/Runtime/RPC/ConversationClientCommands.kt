package ai.openox.ox.runtime.rpc

import ai.openox.ox.android.remote.HostError
import ai.openox.ox.runtime.conversations.UserInputField
import ai.openox.ox.diagnostics.OxLog
import ai.openox.ox.runtime.LocalHost
import ai.openox.ox.runtime.LocalHost.Companion.INVALID_PARAMS
import ai.openox.ox.runtime.LocalHost.Ending
import ai.openox.ox.runtime.LocalHost.Session
import ai.openox.ox.runtime.conversations.blocks
import ai.openox.ox.runtime.conversations.identifier
import ai.openox.ox.runtime.conversations.load
import ai.openox.ox.runtime.conversations.model
import ai.openox.ox.runtime.conversations.reference
import ai.openox.ox.runtime.conversations.remember
import ai.openox.ox.runtime.conversations.save
import ai.openox.ox.runtime.conversations.start
import ai.openox.ox.runtime.conversations.status
import ai.openox.ox.runtime.durable.fork
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.add
import kotlinx.serialization.json.addJsonObject
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonArray
import kotlinx.serialization.json.putJsonObject

internal suspend fun LocalHost.view(session: Session): JsonElement {
    load(session)
    val summary = (runtime.command(buildJsonObject {
        put("action", "applicationSummary")
        put("reference", reference(session.number))
    }) as JsonObject)["item"] as? JsonObject
    val unread = (summary?.get("unread") as? JsonPrimitive)?.booleanOrNull == true
    if (unread && !session.running) save(session) { put("unread", false) }
    return buildJsonObject {
        putJsonObject("data") {
            put("id", identifier(session.number))
            put("title", (summary?.get("presentation") as? JsonObject)?.text("title").orEmpty())
            put("providerId", session.choice.providerId)
            put("model", model(session.choice))
            put("temporary", false)
            put("blocks", blocks(session))
            put("isBusy", session.running)
            put("status", status(session, unread = false))
            when (val ending = session.ending) {
                Ending.Stopped -> putJsonObject("turnEnding") { put("kind", "stopped") }
                is Ending.Failed -> putJsonObject("turnEnding") {
                    put("kind", "failed")
                    put("message", ending.message)
                }
                null -> Unit
            }
            session.prompt?.let { prompt ->
                putJsonObject("pendingPrompt") {
                    put("id", prompt.id)
                    put("prompt", prompt.text)
                    putJsonArray("options") { prompt.options.forEach { add(it) } }
                    put("allowsCustomAnswer", prompt.allowsCustomAnswer)
                    put("requiresApp", prompt.form?.isSensitive == true)
                    prompt.form?.let { form ->
                        putJsonArray("fields") {
                            form.fields.forEach { field ->
                                addJsonObject {
                                    put("name", field.name)
                                    put("label", field.label)
                                    put("secure", field.storage !is UserInputField.Storage.Plain)
                                    field.prefill?.let { put("prefill", it) }
                                }
                            }
                        }
                        form.link?.let { (url, label) ->
                            putJsonObject("link") {
                                put("url", url)
                                put("label", label)
                            }
                        }
                    }
                }
            }
            putJsonArray("followIntents") {
                if (!session.running && session.prompt == null) session.followIntents.forEach { intent ->
                    addJsonObject {
                        put("label", intent.label)
                        put("message", intent.message)
                    }
                }
            }
            putJsonArray("queued") {
                session.queue.forEach { queued ->
                    addJsonObject {
                        put("id", queued.id)
                        put("text", queued.text)
                        putJsonArray("attachments") {}
                    }
                }
            }
            putJsonArray("services") { services.attached(session.number).sorted().forEach { add(it) } }
        }
    }
}

internal fun LocalHost.handleListSkills(): JsonElement = buildJsonObject {
    putJsonArray("skills") {
        skills.userFacing.forEach { skill ->
            addJsonObject {
                put("name", skill.name)
                put("description", skill.description)
                putJsonArray("services") { skill.services.forEach { add(it) } }
            }
        }
    }
}

private fun LocalHost.userTurns(session: Session): List<Pair<Int, JsonObject>> =
    session.messages.withIndex().filter { it.value.text("role") == "user" }.map { it.index to it.value }

private fun LocalHost.blockIndex(session: Session, blockId: String): Int {
    val index = Regex("^[mt](\\d+)(?:\\.\\d+)?$").find(blockId)?.groupValues?.get(1)?.toIntOrNull()
    if (index == null || index !in session.messages.indices) throw HostError.Rpc(INVALID_PARAMS, "unknown block: $blockId")
    return index
}

private suspend fun LocalHost.forked(session: Session, beforeUser: Int, command: String): Session {
    load(session)
    if (session.running) throw HostError.Rpc(INVALID_PARAMS, "Wait for the reply to finish before using $command")
    val title = (runtime.command(buildJsonObject {
        put("action", "applicationSummary")
        put("reference", reference(session.number))
    }) as? JsonObject)?.let { ((it["item"] as? JsonObject)?.get("presentation") as? JsonObject)?.text("title") }
    val number = fork(session.number, beforeUser, title)
    val branched = sessions.getOrPut(number) { Session(number) }.apply { choice = session.choice }
    remember(branched)
    load(branched)
    runtime.command(buildJsonObject {
        put("action", "conversationPresent")
        put("reference", reference(number))
        putJsonObject("presentation") { put("visible", true) }
    })
    active = number
    OxLog.info("localHost.$command", "conversation" to session.number, "fork" to number, "beforeUser" to beforeUser)
    return branched
}

internal suspend fun LocalHost.handleBranchConversation(session: Session, params: JsonObject): JsonElement {
    load(session)
    val index = blockIndex(session, params.text("blockId").orEmpty())
    val users = userTurns(session).count { it.first <= index }
    val branched = forked(session, users, "branch")
    return buildJsonObject { put("conversationId", identifier(branched.number)) }
}

internal suspend fun LocalHost.handleRerunConversation(session: Session, params: JsonObject, replacing: String?, command: String): JsonElement {
    load(session)
    val index = blockIndex(session, params.text("blockId").orEmpty())
    val turns = userTurns(session)
    val cut = turns.indexOfLast { it.first <= index }.takeIf { it >= 0 } ?: throw HostError.Rpc(INVALID_PARAMS, "cannot rerun from block ${params.text("blockId")}")
    val text = replacing ?: turns[cut].second.text()
    if (text.isBlank()) throw HostError.Rpc(INVALID_PARAMS, "provide a message")
    val replacement = forked(session, cut, command)
    start(replacement, text)
    return buildJsonObject { put("conversationId", identifier(replacement.number)) }
}

internal suspend fun LocalHost.handleRetryFailedConversation(session: Session): JsonElement {
    load(session)
    if (session.running || session.ending !is Ending.Failed) throw HostError.Rpc(INVALID_PARAMS, "the last reply did not fail")
    OxLog.info("localHost.retryFailed", "conversation" to session.number)
    start(session, null)
    return buildJsonObject { put("conversationId", identifier(session.number)) }
}

internal fun LocalHost.handleCancelQueuedConversation(session: Session, params: JsonObject): JsonElement {
    val id = params.text("blockId").orEmpty()
    if (session.queue.none { it.id == id }) throw HostError.Rpc(INVALID_PARAMS, "unknown queued message: $id")
    session.queue = session.queue.filter { it.id != id }
    OxLog.info("localHost.cancelQueued", "conversation" to session.number, "remaining" to session.queue.size)
    return JsonObject(emptyMap())
}

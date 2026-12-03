package ai.openox.ox.runtime.rpc

import ai.openox.ox.runtime.LocalHost
import ai.openox.ox.runtime.LocalHost.Companion.ALLOW
import ai.openox.ox.runtime.LocalHost.Companion.DENY
import ai.openox.ox.runtime.LocalHost.Ending
import ai.openox.ox.runtime.LocalHost.Session
import ai.openox.ox.runtime.conversations.blocks
import ai.openox.ox.runtime.conversations.identifier
import ai.openox.ox.runtime.conversations.load
import ai.openox.ox.runtime.conversations.model
import ai.openox.ox.runtime.conversations.reference
import ai.openox.ox.runtime.conversations.save
import ai.openox.ox.runtime.conversations.status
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
                    putJsonArray("options") {
                        add(ALLOW)
                        add(DENY)
                    }
                    put("allowsCustomAnswer", false)
                    put("requiresApp", false)
                }
            }
            putJsonArray("followIntents") {}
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

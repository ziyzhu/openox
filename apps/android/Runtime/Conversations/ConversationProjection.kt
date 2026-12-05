package ai.openox.ox.runtime.conversations

import ai.openox.ox.runtime.LocalHost
import ai.openox.ox.runtime.LocalHost.Companion.FAILURE_LENGTH
import ai.openox.ox.runtime.LocalHost.Session
import android.os.Build
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.add
import kotlinx.serialization.json.addJsonObject
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.longOrNull
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonArray
import kotlinx.serialization.json.putJsonObject

internal fun LocalHost.blocks(session: Session): JsonArray {
    val catalog = skills.all
    val messages = session.messages + listOfNotNull(session.interrupted, session.live)
    val results = messages.filter { it.text("role") == "toolResult" }.mapNotNull { result -> result.text("toolCallId")?.let { it to result } }.toMap()
    val blocks = mutableListOf<JsonObject>()
    val steps = mutableListOf<JsonObject>()
    var opened = 0.0
    var origin = 0
    var latest = 0.0
    fun flush(completed: Double?) {
        if (steps.isEmpty()) return
        val entries = JsonArray(steps.toList())
        steps.clear()
        blocks += buildJsonObject {
            put("id", "t$origin")
            put("createdAt", opened)
            putJsonObject("kind") {
                put("type", "thinking")
                putJsonObject("trace") {
                    put("entries", entries)
                    completed?.let { put("completedAt", it) }
                }
            }
        }
    }
    val reported = session.progress.groupBy({ it.first }, { it.second })
    messages.forEachIndexed { index, message ->
        val seconds = ((message["timestamp"] as? JsonPrimitive)?.longOrNull ?: 0L) / 1000.0
        latest = maxOf(latest, seconds)
        reported[index]?.forEachIndexed { part, note ->
            flush(seconds)
            blocks += buildJsonObject {
                put("id", "p$index.$part")
                put("createdAt", seconds)
                putJsonObject("kind") {
                    put("type", "agentContent")
                    putJsonArray("items") { addJsonObject { put("progress", note) } }
                }
            }
        }
        fun step(entry: JsonObject) {
            if (steps.isEmpty()) {
                opened = seconds
                origin = index
            }
            steps += entry
        }
        when (message.text("role")) {
            "user" -> {
                flush(seconds)
                blocks += buildJsonObject {
                    put("id", "m$index")
                    put("createdAt", seconds)
                    val parts = (message["content"] as? JsonArray).orEmpty().filterIsInstance<JsonObject>().filter { it.text("type") == "text" }.mapNotNull { it.text("text") }
                    val attached = parts.mapNotNull { ATTACHMENT.matchEntire(it)?.groupValues?.get(1) }
                    val intent = parts.filter { ATTACHMENT.matchEntire(it) == null }.joinToString("")
                    val invoked = catalog.firstNotNullOfOrNull { skill ->
                        when {
                            intent == skill.instructions -> skill to ""
                            intent.startsWith(skill.instructions + "\n\n") -> skill to intent.removePrefix(skill.instructions + "\n\n")
                            else -> null
                        }
                    }
                    putJsonObject("kind") {
                        if (invoked != null) {
                            put("type", "userSkill")
                            putJsonObject("skillInvocation") {
                                putJsonObject("skill") {
                                    put("name", invoked.first.name)
                                    put("description", invoked.first.description)
                                    put("instructions", invoked.first.instructions)
                                }
                                put("argument", invoked.second)
                            }
                        } else {
                            put("type", "userText")
                            put("text", intent)
                        }
                        putJsonArray("attachments") {
                            attached.forEach { path ->
                                addJsonObject {
                                    put("fileName", path.substringAfterLast('/'))
                                    put("virtualPath", path)
                                }
                            }
                        }
                    }
                }
            }
            "assistant" -> {
                val text = StringBuilder()
                var part = 0
                fun say() {
                    if (text.isEmpty()) return
                    val spoken = text.toString()
                    text.clear()
                    flush(seconds)
                    blocks += buildJsonObject {
                        put("id", if (part == 0) "m$index" else "m$index.$part")
                        put("createdAt", seconds)
                        putJsonObject("kind") {
                            put("type", "agentContent")
                            putJsonArray("items") { addJsonObject { put("text", spoken) } }
                        }
                    }
                    part += 1
                }
                (message["content"] as? JsonArray).orEmpty().filterIsInstance<JsonObject>().forEach { block ->
                    when (block.text("type")) {
                        "text" -> text.append(block.text("text").orEmpty())
                        "thinking" -> block.text("thinking")?.takeIf { it.isNotBlank() }?.let { thought ->
                            say()
                            step(buildJsonObject {
                                put("kind", "reasoning")
                                putJsonObject("reasoning") { put("text", thought) }
                            })
                        }
                        "toolCall" -> {
                            say()
                            step(invocation(block, results[block.text("id")], session.running))
                        }
                        else -> Unit
                    }
                }
                say()
            }
            else -> Unit
        }
    }
    flush(if (session.running) null else latest)
    return JsonArray(blocks)
}

internal fun LocalHost.invocation(call: JsonObject, result: JsonObject?, running: Boolean) = buildJsonObject {
    put("kind", "invocation")
    putJsonObject("invocation") {
        put("name", call.text("name").orEmpty())
        put("purpose", (call["arguments"] as? JsonObject)?.text("purpose").orEmpty())
        putJsonObject("outcome") {
            when {
                result == null && running -> putJsonObject("running") {}
                result == null -> putJsonObject("failed") { put("_0", "Interrupted") }
                (result["isError"] as? JsonPrimitive)?.booleanOrNull == true ->
                    putJsonObject("failed") { put("_0", result.text().lineSequence().lastOrNull { it.isNotBlank() }.orEmpty().removePrefix("[error] ").take(FAILURE_LENGTH)) }
                else -> putJsonObject("succeeded") {}
            }
        }
    }
}

internal fun LocalHost.conversational(messages: JsonElement?): List<JsonObject> =
    (messages as? JsonArray).orEmpty().filterIsInstance<JsonObject>().filter { it.text("role") != "system" }

private val ATTACHMENT = Regex("^\\[Attachment: (/[^\\]]+)]$")

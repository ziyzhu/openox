package ai.openox.ox.runtime.durable

import ai.openox.ox.runtime.LocalHost
import ai.openox.ox.runtime.conversations.reference
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.put

internal suspend fun LocalHost.fork(source: Int, beforeUser: Int, title: String?): Int {
    val loaded = runtime.command(buildJsonObject {
        put("action", "applicationLoad")
        put("reference", reference(source))
    }) as? JsonObject ?: throw AgentRuntimeException("Invalid committed history")
    var users = 0
    var previous: Int? = null
    for (entry in (loaded["entries"] as? JsonArray).orEmpty()) {
        val fields = entry as? JsonObject ?: throw AgentRuntimeException("Invalid committed history")
        val entryId = (fields["id"] as? JsonPrimitive)?.intOrNull ?: throw AgentRuntimeException("Invalid committed history")
        val kind = (fields["kind"] as? JsonPrimitive)?.contentOrNull
        if (kind != "pi.reset" && kind != "pi.compaction") {
            val models = (fields["model"] as? JsonArray).orEmpty().filter { role(it) != "system" }
            models.forEachIndexed { offset, model ->
                if (role(model) != "user") return@forEachIndexed
                if (users == beforeUser) {
                    val at = previous?.takeIf { offset == 0 } ?: throw AgentRuntimeException("Selected turn cannot be split at a committed boundary")
                    return forkAt(source, at, title)
                }
                users += 1
            }
        }
        previous = entryId
    }
    val last = previous
    if (users == beforeUser && last != null) return forkAt(source, last, title)
    throw AgentRuntimeException("Selected user turn is not committed")
}

private suspend fun LocalHost.forkAt(source: Int, entryId: Int, title: String?): Int {
    val result = runtime.command(buildJsonObject {
        put("action", "conversationFork")
        put("reference", reference(source))
        put("entryID", entryId)
        title?.let { put("title", it) }
    }) as? JsonObject
    return ((result?.get("reference") as? JsonObject)?.get("conversationID") as? JsonPrimitive)?.intOrNull
        ?: throw AgentRuntimeException("Missing fork identity")
}

private fun role(model: kotlinx.serialization.json.JsonElement) = ((model as? JsonObject)?.get("role") as? JsonPrimitive)?.contentOrNull

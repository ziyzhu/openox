package ai.openox.ox.runtime

import ai.openox.ox.runtime.LocalHost.Companion.LIST_PAGE
import ai.openox.ox.runtime.LocalHost.Ending
import ai.openox.ox.runtime.LocalHost.Session
import ai.openox.ox.runtime.agent.llm.providers.MockModel
import ai.openox.ox.runtime.conversations.identifier
import ai.openox.ox.runtime.conversations.remoteBinding
import java.time.Instant
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.longOrNull
import kotlinx.serialization.json.put

internal suspend fun LocalHost.listConversations(): List<ConversationSummary> {
    val summaries = mutableListOf<ConversationSummary>()
    var cursor: JsonElement = JsonNull
    do {
        val page = runtime.command(buildJsonObject {
            put("action", "applicationList")
            put("limit", LIST_PAGE)
            put("listCursor", cursor)
        }) as JsonObject
        (page["items"] as? JsonArray).orEmpty().forEach { item -> summary(item as JsonObject)?.let(summaries::add) }
        cursor = page["next"] ?: JsonNull
    } while (cursor !is JsonNull)
    return summaries
}

private fun LocalHost.summary(item: JsonObject): ConversationSummary? {
    val number = ((item["reference"] as? JsonObject)?.get("conversationID") as? JsonPrimitive)?.intOrNull ?: return null
    val at = (item["lastMessageAt"] as? JsonPrimitive)?.longOrNull?.let(Instant::ofEpochMilli) ?: return null
    val metadata = item["metadata"] as? JsonObject
    val status = status(sessions[number], (item["unread"] as? JsonPrimitive)?.booleanOrNull == true)
    return ConversationSummary(
        id = identifier(number),
        title = (item["presentation"] as? JsonObject)?.text("title").orEmpty(),
        model = ((item["agent"] as? JsonObject)?.get("model") as? JsonObject)?.text("modelId") ?: MockModel.ID,
        createdAt = at,
        lastActivity = at,
        active = false,
        state = state(status),
        agent = remoteBinding(metadata),
        pinned = (item["favorite"] as? JsonPrimitive)?.booleanOrNull == true,
        status = status,
        parentID = metadata?.text("parentConversationID"),
    )
}

private fun state(status: String): String = when {
    status == "thinking" || status == "streaming" -> "running"
    status.startsWith("awaiting.") -> "awaiting"
    else -> status
}

internal fun LocalHost.status(session: Session?, unread: Boolean): String = when {
    session?.prompt != null -> if (session.prompt?.approval == true) "awaiting.approval" else "awaiting.reply"
    session?.running == true -> if (session.live.text().isEmpty()) "thinking" else "streaming"
    session?.ending is Ending.Stopped -> "stopped"
    session?.ending is Ending.Failed -> "failed"
    unread -> "unread"
    else -> "read"
}

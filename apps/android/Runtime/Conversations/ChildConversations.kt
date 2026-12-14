package ai.openox.ox.runtime.conversations

import ai.openox.ox.diagnostics.OxLog
import ai.openox.ox.runtime.LocalHost
import ai.openox.ox.runtime.LocalHost.Companion.TITLE_LENGTH
import ai.openox.ox.runtime.LocalHost.Ending
import ai.openox.ox.runtime.LocalHost.Session
import ai.openox.ox.runtime.stopConversation
import ai.openox.ox.runtime.vm.OxFunctionError
import java.time.Instant
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.put

sealed interface ChildConversationState {
    enum class Attention(val raw: String) { Approval("approval"), Reply("reply"), Login("login"), Verification("verification"), Payment("payment") }

    data object Running : ChildConversationState
    data class NeedsUser(val attention: Attention) : ChildConversationState
    data object Idle : ChildConversationState
    data object Stopped : ChildConversationState
    data class Failed(val message: String) : ChildConversationState

    val label: String get() = when (this) {
        Running -> "running"
        is NeedsUser -> "needsUser"
        Idle -> "idle"
        Stopped -> "stopped"
        is Failed -> "failed"
    }

    companion object {
        internal fun of(conversation: Session): ChildConversationState {
            val prompt = conversation.prompt
            return when {
                prompt != null -> NeedsUser(if (prompt.approval) Attention.Approval else Attention.Reply)
                conversation.running || !conversation.queue.isEmpty -> Running
                else -> when (val ending = conversation.ending) {
                    Ending.Stopped -> Stopped
                    is Ending.Failed -> Failed(ending.message)
                    null -> Idle
                }
            }
        }
    }
}

data class ChildConversationSnapshot(val id: String, val title: String, val state: ChildConversationState, val updatedAt: Instant) {
    val value: JsonObject get() = buildJsonObject {
        put("id", id)
        put("title", title)
        put("state", state.label)
        put("updatedAt", updatedAt.toString())
        if (state is ChildConversationState.NeedsUser) put("blocked", state.attention.raw)
        if (state is ChildConversationState.Failed && state.message.isNotEmpty()) put("error", state.message.take(200))
    }
}

internal const val MAXIMUM_RUNNING_CHILDREN = 3

internal suspend fun LocalHost.children(parent: Session): List<ChildConversationSnapshot> =
    parent.children.mapNotNull { number -> childSnapshot(withContext(serial) { sessions.getOrPut(number) { Session(number) }.also { load(it) } }) }

internal suspend fun LocalHost.childSnapshot(child: Session): ChildConversationSnapshot? {
    val item = summaryItem(child.number) ?: return null
    val at = (item["lastMessageAt"] as? JsonPrimitive)?.contentOrNull?.toLongOrNull()?.let(Instant::ofEpochMilli) ?: Instant.now()
    return ChildConversationSnapshot(identifier(child.number), (item["presentation"] as? JsonObject)?.text("title").orEmpty(), ChildConversationState.of(child), at)
}

internal suspend fun LocalHost.startChild(
    prompt: String,
    title: String?,
    domains: List<String>,
    model: JsonObject?,
    parent: Session,
): Session {
    if (parent.parent != null) {
        throw OxFunctionError("delegation_unavailable", "ox.conversation.start: a child conversation cannot start another conversation. Do the work in this conversation.")
    }
    val running = parent.children.count { number -> sessions[number]?.running == true }
    if (running >= MAXIMUM_RUNNING_CHILDREN) {
        throw OxFunctionError(
            "delegation_limit",
            "ox.conversation.start: at most $MAXIMUM_RUNNING_CHILDREN child conversations can run at once. Wait for a running child with ox.conversation.wait, or stop one, before starting another.",
        )
    }
    val created = withContext(serial) {
        create(buildJsonObject {
            model?.text("provider")?.let { put("providerId", it) }
            model?.text("model")?.let { put("modelId", it) }
        }, parent = parent.number)
    } as JsonObject
    val child = sessions.getValue(number(created.text("conversationId")!!)!!)
    withContext(serial) {
        parent.children = parent.children + child.number
        save(parent) {}
        child.titled = title != null
        save(child) { title?.let { put("title", it.take(TITLE_LENGTH)) } }
        if (domains.isNotEmpty()) services.assign(child.number, domains)
        send(child, buildJsonObject { put("text", prompt) })
    }
    OxLog.info(
        "delegation.start", "parent" to parent.number, "child" to child.number, "services" to domains.size,
        "model" to (model?.text("model") ?: "default"), "running" to running + 1,
    )
    return child
}

internal suspend fun LocalHost.child(id: String?, parent: Session): Session {
    val number = id?.let(::number)
        ?: throw OxFunctionError("invalid_arguments", "ox.conversation: a valid child conversation id is required. Use an id from the child_conversations section or ox.conversation.children.")
    if (number !in parent.children) {
        throw OxFunctionError("not_found", "ox.conversation: $id is not a child of this conversation. Use an id from the child_conversations section or ox.conversation.children.")
    }
    if (summaryItem(number) == null) {
        withContext(serial) { forgetDeletedChild(number, parent.number) }
        OxLog.info("delegation.missing", "parent" to parent.number, "child" to number)
        throw OxFunctionError("not_found", "ox.conversation: child conversation $id was deleted. Tell the user the child conversation no longer exists.")
    }
    return withContext(serial) { sessions.getOrPut(number) { Session(number) }.also { load(it) } }
}

internal suspend fun LocalHost.forgetDeletedChild(childID: Int, parentID: Int) {
    val parent = sessions[parentID] ?: return
    parent.children = parent.children - childID
    save(parent) {}
}

internal suspend fun LocalHost.stopChildren(parent: Session) {
    for (number in parent.children) {
        val child = sessions[number]?.takeIf { it.running } ?: continue
        stopConversation(child)
        OxLog.info("delegation.stop", "parent" to parent.number, "child" to number, "by" to "cascade")
    }
}

private suspend fun LocalHost.summaryItem(number: Int): JsonObject? = runCatching {
    (runtime.command(buildJsonObject {
        put("action", "applicationSummary")
        put("reference", reference(number))
    }) as? JsonObject)?.get("item") as? JsonObject
}.getOrNull()

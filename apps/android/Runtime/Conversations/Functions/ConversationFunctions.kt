package ai.openox.ox.runtime.conversations

import ai.openox.ox.diagnostics.OxLog
import ai.openox.ox.runtime.LocalHost
import ai.openox.ox.runtime.LocalHost.Companion.ALLOW
import ai.openox.ox.runtime.LocalHost.Companion.DENY
import ai.openox.ox.runtime.LocalHost.Companion.MOCK
import ai.openox.ox.runtime.agent.llm.providers.MockModel
import ai.openox.ox.runtime.LocalHost.Companion.TITLE_LENGTH
import ai.openox.ox.runtime.LocalHost.Ending
import ai.openox.ox.runtime.LocalHost.Session
import ai.openox.ox.runtime.vm.OxFunctionError
import java.time.Instant
import kotlinx.coroutines.delay
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonArray

internal suspend fun LocalHost.conversationFunction(conversation: Int, name: String, arguments: JsonObject): JsonElement = when (name) {
    "ox.conversation.start" -> startChild(conversation, arguments)
    "ox.conversation.send" -> {
        val text = arguments.text("text")?.trim().orEmpty().ifEmpty { throw OxFunctionError("invalid_arguments", "ox.conversation.send: text must not be empty.") }
        val child = child(conversation, arguments)
        withContext(serial) { send(child, buildJsonObject { put("text", text) }) }
        OxLog.info("delegation.send", "parent" to conversation, "child" to child.number, "chars" to text.length)
        childValue(child)
    }
    "ox.conversation.wait" -> {
        val child = child(conversation, arguments)
        val timeout = ((arguments["timeoutSeconds"] as? JsonPrimitive)?.intOrNull ?: DEFAULT_WAIT_SECONDS).coerceIn(1, MAX_WAIT_SECONDS)
        val deadline = System.currentTimeMillis() + timeout * 1000L
        while (childState(child) == "running" && System.currentTimeMillis() < deadline) delay(POLL_MS)
        val state = childState(child)
        OxLog.info("delegation.wait", "parent" to conversation, "child" to child.number, "state" to state, "timeout" to timeout)
        val value = childValue(child)
        if (state != "running") latestReply(child)?.let { JsonObject(value + ("reply" to JsonPrimitive(it))) } ?: value else value
    }
    "ox.conversation.search" -> searchConversations(conversation, arguments)
    "ox.conversation.stop" -> {
        val child = child(conversation, arguments)
        val wasRunning = child.running
        withContext(serial) { stop(child) }
        OxLog.info("delegation.stop", "parent" to conversation, "child" to child.number, "wasRunning" to wasRunning)
        buildJsonObject {
            put("id", identifier(child.number))
            put("wasRunning", wasRunning)
        }
    }
    "ox.conversation.children" -> {
        val parent = withContext(serial) { sessions.getOrPut(conversation) { Session(conversation) }.also { load(it) } }
        buildJsonObject {
            putJsonArray("children") {
                parent.children.forEach { number ->
                    val child = withContext(serial) { sessions.getOrPut(number) { Session(number) }.also { load(it) } }
                    add(childValue(child))
                }
            }
        }
    }
    "ox.conversation.model", "ox.conversation.setModel", "ox.conversation.delete" -> conversationModelFunction(conversation, name, arguments)
    else -> throw OxFunctionError("unavailable", "$name is not available on this device yet")
}

private suspend fun LocalHost.startChild(conversation: Int, arguments: JsonObject): JsonElement {
    val prompt = arguments.text("prompt")?.trim().orEmpty().ifEmpty { throw OxFunctionError("invalid_arguments", "ox.conversation.start: prompt must not be empty.") }
    if (arguments.text("agent") != null || arguments["folder"] != null) throw OxFunctionError("unavailable", "Remote agents are not available on this device yet; omit agent to run on this device.")
    val parent = withContext(serial) { sessions.getOrPut(conversation) { Session(conversation) }.also { load(it) } }
    if (parent.parent != null) throw OxFunctionError("delegation_unavailable", "ox.conversation.start: a child conversation cannot start another conversation. Do the work in this conversation.")
    val running = parent.children.count { number -> sessions[number]?.running == true }
    if (running >= MAX_RUNNING_CHILDREN) {
        throw OxFunctionError("delegation_limit", "ox.conversation.start: at most $MAX_RUNNING_CHILDREN child conversations can run at once. Wait for a running child with ox.conversation.wait, or stop one, before starting another.")
    }
    val model = arguments["model"] as? JsonObject
    val created = withContext(serial) {
        create(buildJsonObject {
            model?.text("provider")?.let { put("providerId", it) }
            model?.text("model")?.let { put("modelId", it) }
        }, parent = conversation)
    } as JsonObject
    val child = sessions.getValue(number(created.text("conversationId")!!)!!)
    val domains = (arguments["services"] as? JsonArray).orEmpty().mapNotNull { (it as? JsonPrimitive)?.contentOrNull }
    withContext(serial) {
        parent.children = parent.children + child.number
        save(parent) {}
        val title = arguments.text("title")?.trim()?.takeIf { it.isNotEmpty() }
        child.titled = title != null
        save(child) { title?.let { put("title", it.take(TITLE_LENGTH)) } }
        if (domains.isNotEmpty()) services.assign(child.number, domains)
        send(child, buildJsonObject { put("text", prompt) })
    }
    OxLog.info("delegation.start", "parent" to conversation, "child" to child.number, "services" to domains.size, "running" to running + 1)
    return childValue(child)
}

private suspend fun LocalHost.child(conversation: Int, arguments: JsonObject): Session {
    val id = arguments.text("id")
    val number = id?.let(::number) ?: throw OxFunctionError("invalid_arguments", "ox.conversation: a valid child conversation id is required. Use an id from the child_conversations section or ox.conversation.children.")
    return withContext(serial) {
        val parent = sessions.getOrPut(conversation) { Session(conversation) }.also { load(it) }
        if (number !in parent.children) throw OxFunctionError("not_found", "ox.conversation: $id is not a child of this conversation. Use an id from the child_conversations section or ox.conversation.children.")
        sessions.getOrPut(number) { Session(number) }.also { load(it) }
    }
}

private fun LocalHost.childState(child: Session): String = when {
    child.prompt != null -> "needsUser"
    child.running || child.queue.isNotEmpty() -> "running"
    child.ending is Ending.Stopped -> "stopped"
    child.ending is Ending.Failed -> "failed"
    else -> "idle"
}

private suspend fun LocalHost.childValue(child: Session): JsonObject {
    val item = (runtime.command(buildJsonObject {
        put("action", "applicationSummary")
        put("reference", reference(child.number))
    }) as? JsonObject)?.get("item") as? JsonObject
    val state = childState(child)
    val at = ((item?.get("lastMessageAt") as? JsonPrimitive)?.contentOrNull?.toLongOrNull())?.let { Instant.ofEpochMilli(it).toString() } ?: Instant.now().toString()
    return buildJsonObject {
        put("id", identifier(child.number))
        put("title", (item?.get("presentation") as? JsonObject)?.text("title").orEmpty())
        put("state", state)
        put("updatedAt", at)
        if (state == "needsUser") put("blocked", if (child.prompt?.options == listOf(ALLOW, DENY)) "approval" else "reply")
        (child.ending as? Ending.Failed)?.message?.takeIf { it.isNotEmpty() }?.let { put("error", it.take(200)) }
    }
}

private fun replyTexts(child: Session): List<String> =
    child.messages.reversed().takeWhile { message ->
        message.text("role") != "user" || (message["content"] as? JsonArray).orEmpty().filterIsInstance<JsonObject>().all { it.text("text").isNullOrBlank() }
    }.reversed().mapNotNull { message ->
        if (message.text("role") != "assistant") return@mapNotNull null
        (message["content"] as? JsonArray).orEmpty().filterIsInstance<JsonObject>()
            .filter { it.text("type") == "text" }.mapNotNull { it.text("text") }.joinToString("\n").trim()
            .takeIf { it.isNotEmpty() }?.take(MAX_MESSAGE_CHARACTERS)
    }

private fun latestReply(child: Session): String? =
    replyTexts(child).joinToString("\n\n").takeIf { it.isNotEmpty() }?.take(MAX_MESSAGE_CHARACTERS)

private suspend fun LocalHost.searchConversations(caller: Int, arguments: JsonObject): JsonElement {
    val query = arguments.text("query")?.trim().orEmpty()
    if (query.isEmpty()) throw OxFunctionError("invalid_arguments", "ox.conversation.search: query must not be empty. Pass the words to look for.")
    val request = buildJsonObject {
        put("action", "conversationSearch")
        put("query", query)
        arguments.text("conversation")?.let { id ->
            val reference = storedConversation(id)
            val visible = (runtime.command(buildJsonObject {
                put("action", "conversationVisible")
                put("reference", reference(reference))
            }) as? JsonObject)?.get("visible") as? JsonPrimitive
            if (visible?.booleanOrNull != true) throw unknownConversation(id)
            put("conversation", reference)
        }
        listOf("role", "limit", "context").forEach { key -> arguments[key]?.let { put(key, it) } }
        listOf("after", "before").forEach { key ->
            val text = arguments.text(key) ?: return@forEach
            val at = runCatching { Instant.parse(text) }.getOrNull()
                ?: runCatching { java.time.OffsetDateTime.parse(text).toInstant() }.getOrNull()
                ?: throw OxFunctionError("invalid_arguments", "ox.conversation.search: $key must be an ISO 8601 time. Use a time such as 2026-01-31T00:00:00Z.")
            put(key, at.toEpochMilli().toDouble())
        }
    }
    val started = System.nanoTime()
    val found = ((runtime.command(request) as? JsonObject)?.get("results") as? JsonArray).orEmpty()
    val titles = mutableMapOf<Int, String>()
    val results = found.mapNotNull { item ->
        val fields = (item as? JsonObject)?.toMutableMap() ?: return@mapNotNull null
        val number = (fields.remove("conversationID") as? JsonPrimitive)?.intOrNull ?: return@mapNotNull null
        val title = titles.getOrPut(number) { (fields["title"] as? JsonPrimitive)?.contentOrNull?.takeIf { it.isNotEmpty() } ?: conversationTitle(number) }
        fields["id"] = JsonPrimitive(identifier(number))
        fields["path"] = JsonPrimitive("conversations/$number")
        fields["title"] = JsonPrimitive(title)
        JsonObject(fields)
    }
    OxLog.info("conversation.search", "caller" to caller, "results" to results.size, "scoped" to (request["conversation"] != null), "durationMs" to (System.nanoTime() - started) / 1_000_000)
    return buildJsonObject { put("results", JsonArray(results)) }
}

private fun LocalHost.storedConversation(id: String): Int =
    id.toLongOrNull()?.takeIf { it in 0..Int.MAX_VALUE }?.toInt() ?: number(id) ?: throw unknownConversation(id)

private suspend fun LocalHost.conversationTitle(number: Int): String =
    (((runtime.command(buildJsonObject {
        put("action", "applicationSummary")
        put("reference", reference(number))
    }) as? JsonObject)?.get("item") as? JsonObject)?.get("presentation") as? JsonObject)?.text("title").orEmpty()

private fun unknownConversation(id: String) = OxFunctionError(
    "not_found",
    "ox.conversation.search: $id is not a saved conversation in this Profile. Use an id from ox.conversation.search or ox.conversation.children, or a number listed under conversations/.",
)

private fun JsonObject.text(key: String): String? = (this[key] as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull

private const val MAX_RUNNING_CHILDREN = 3
private const val DEFAULT_WAIT_SECONDS = 120
private const val MAX_WAIT_SECONDS = 600
private const val MAX_MESSAGE_CHARACTERS = 4_000
private const val POLL_MS = 100L

internal suspend fun LocalHost.conversationModelFunction(conversation: Int, name: String, arguments: JsonObject): JsonElement {
    val session = withContext(serial) { sessions.getOrPut(conversation) { Session(conversation) }.also { load(it) } }
    return when (name) {
        "ox.conversation.model" -> modelStatus(session)
        "ox.conversation.setModel" -> {
            val selection = arguments["selection"] as? JsonObject ?: throw OxFunctionError("invalid_arguments", "ox.conversation.setModel: provide selection.")
            val provider = selection.text("provider") ?: throw OxFunctionError("invalid_arguments", "ox.conversation.setModel: provide selection.provider.")
            val model = selection.text("model") ?: throw OxFunctionError("invalid_arguments", "ox.conversation.setModel: provide selection.model.")
            val thinking = selection["thinkingLevel"]
            val choice = runCatching {
                chosen(buildJsonObject {
                    put("providerId", provider)
                    put("modelId", model)
                    (thinking as? JsonPrimitive)?.contentOrNull?.let { put("reasoningEffort", it) }
                })
            }.getOrNull() ?: throw OxFunctionError("invalid_arguments", "ox.conversation.setModel: $provider/$model is not an available, authenticated model. Use provider IDs from ox.provider.list and model IDs from ox.provider.get.")
            val effort = if (thinking == null && choice.providerId == session.choice.providerId && choice.modelId == session.choice.modelId) session.choice.effort else choice.effort
            val next = choice.copy(effort = effort)
            val changed = next != session.choice
            withContext(serial) {
                session.choice = next
                remember(session)
            }
            OxLog.info("conversation.setModel", "conversation" to conversation, "provider" to next.providerId, "model" to next.modelId, "changed" to changed)
            buildJsonObject {
                put("status", "applied")
                put("changed", changed)
                put("selection", buildJsonObject {
                    put("provider", next.providerId)
                    put("model", next.modelId)
                    put("thinkingLevel", next.effort)
                })
            }
        }
        "ox.conversation.delete" -> {
            val target = arguments.text("id")?.let(::number) ?: throw OxFunctionError("invalid_arguments", "ox.conversation.delete: a valid conversation ID and active Profile are required.")
            if (target == conversation) throw OxFunctionError("invalid_arguments", "ox.conversation.delete: choose another existing conversation in the active Profile.")
            val victim = withContext(serial) { sessions.getOrPut(target) { Session(target) }.also { runCatching { load(it) } } }
            val title = ((runtime.command(buildJsonObject {
                put("action", "applicationSummary")
                put("reference", reference(target))
            }) as? JsonObject)?.get("item") as? JsonObject)?.let { (it["presentation"] as? JsonObject)?.text("title") }
                ?: throw OxFunctionError("invalid_arguments", "ox.conversation.delete: choose another existing conversation in the active Profile.")
            if (!confirm(conversation, "Delete the conversation “${title.ifEmpty { "Untitled" }}”? This removes the conversation from your history. This can't be undone.")) {
                throw OxFunctionError("permission_denied", "The user did not allow deleting this conversation. Stop and do not retry unless the user asks")
            }
            withContext(serial) {
                delete(victim)
                victim.parent?.let { parent -> sessions[parent]?.let { owner -> owner.children = owner.children - target; save(owner) {} } }
            }
            OxLog.info("conversation.delete", "caller" to conversation, "target" to target)
            buildJsonObject {
                put("id", identifier(target))
                put("deleted", true)
            }
        }
        else -> throw OxFunctionError("unavailable", "$name is not available on this device yet")
    }
}

private fun LocalHost.modelStatus(session: Session): JsonObject {
    val choice = session.choice
    val entry = providers.entry(choice.providerId)
    val method = when {
        choice == MOCK -> "none"
        entry?.account == true -> "subscription"
        entry?.definition?.needsKey == false -> "none"
        else -> "apiKey"
    }
    val status = when {
        choice == MOCK || method == "none" -> "notRequired"
        entry == null -> "unavailable"
        entry.hasKey -> "ready"
        entry.account -> "signedOut"
        else -> "missingCredential"
    }
    return buildJsonObject {
        put("provider", buildJsonObject {
            put("id", choice.providerId)
            put("name", if (choice == MOCK) MockModel.NAME else entry?.definition?.name ?: choice.providerId)
        })
        put("model", buildJsonObject {
            put("id", choice.modelId)
            put("name", if (choice == MOCK) MockModel.NAME else definition(choice)?.name ?: choice.modelId)
        })
        put("thinkingLevel", choice.effort)
        put("supportsTools", true)
        put("authentication", buildJsonObject {
            put("method", method)
            put("status", status)
            put("settingsPath", "Settings › Model providers")
        })
        put("change", null as String?)
        put("agent", null as String?)
    }
}

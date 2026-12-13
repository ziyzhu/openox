package ai.openox.ox.runtime.conversations

import ai.openox.ox.android.remote.HostError
import ai.openox.ox.diagnostics.OxLog
import ai.openox.ox.runtime.LocalHost
import ai.openox.ox.runtime.LocalHost.Choice
import ai.openox.ox.runtime.LocalHost.Companion.INVALID_PARAMS
import ai.openox.ox.runtime.LocalHost.Companion.LIST_PAGE
import ai.openox.ox.runtime.LocalHost.Companion.MOCK
import ai.openox.ox.runtime.LocalHost.Ending
import ai.openox.ox.runtime.LocalHost.Run
import ai.openox.ox.runtime.LocalHost.Session
import ai.openox.ox.runtime.agent.llm.providers.MockModel
import ai.openox.ox.runtime.services.string
import android.content.Context
import android.os.Build
import androidx.core.content.edit
import java.time.Instant
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.putJsonArray
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.add
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.longOrNull
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonObject

internal fun LocalHost.remember(session: Session) = preferences.edit {
    putString("model.${session.number}", buildJsonObject {
        put("providerId", session.choice.providerId)
        put("modelId", session.choice.modelId)
        session.choice.effort?.let { put("effort", it) }
    }.toString())
}

internal suspend fun LocalHost.list(): JsonElement {
    val rows = mutableListOf<JsonObject>()
    var cursor: JsonElement = JsonNull
    do {
        val page = runtime.command(buildJsonObject {
            put("action", "applicationList")
            put("limit", LIST_PAGE)
            put("listCursor", cursor)
        }) as JsonObject
        (page["items"] as? JsonArray).orEmpty().forEach { item -> row(item as JsonObject)?.let(rows::add) }
        cursor = page["next"] ?: JsonNull
    } while (cursor !is JsonNull)
    return buildJsonObject { put("conversations", JsonArray(rows)) }
}

internal fun LocalHost.row(item: JsonObject): JsonObject? {
    val number = ((item["reference"] as? JsonObject)?.get("conversationID") as? JsonPrimitive)?.intOrNull ?: return null
    val at = (item["lastMessageAt"] as? JsonPrimitive)?.longOrNull?.let { Instant.ofEpochMilli(it).toString() } ?: return null
    val session = sessions[number]
    return buildJsonObject {
        put("id", identifier(number))
        put("title", (item["presentation"] as? JsonObject)?.text("title").orEmpty())
        put("model", ((item["agent"] as? JsonObject)?.get("model") as? JsonObject)?.text("modelId") ?: MockModel.ID)
        put("createdAt", at)
        put("lastActivity", at)
        put("active", false)
        put("pinned", (item["favorite"] as? JsonPrimitive)?.booleanOrNull == true)
        val status = status(session, (item["unread"] as? JsonPrimitive)?.booleanOrNull == true)
        put("state", state(status))
        put("status", status)
    }
}

internal fun state(status: String): String = when {
    status == "thinking" || status == "streaming" -> "running"
    status.startsWith("awaiting.") -> "awaiting"
    else -> status
}

internal fun LocalHost.status(session: Session?, unread: Boolean): String = when {
    session?.running == true -> if (session.live.text().isEmpty()) "thinking" else "streaming"
    session?.ending is Ending.Stopped -> "stopped"
    session?.ending is Ending.Failed -> "failed"
    unread -> "unread"
    else -> "read"
}

internal suspend fun LocalHost.create(params: JsonObject, parent: Int? = null): JsonElement {
    val agentEndpoint = params.text("agentEndpoint")?.let { requested ->
        val endpoint = ai.openox.ox.runtime.agent.connection.RemoteAgentDirectory.endpoint(requested)?.takeIf { remoteAgents.agent(it) != null }
            ?: throw HostError.Rpc(INVALID_PARAMS, "unknown agent: $requested")
        if ((params["temporary"] as? JsonPrimitive)?.booleanOrNull == true) throw HostError.Rpc(INVALID_PARAMS, "remote agents do not run temporary conversations")
        endpoint
    }
    val remote = agentEndpoint?.let { remoteBindingFor(it, params.text("providerId"), params.text("modelId")) }
    val choice = (if (remote == null) chosen(params) else null) ?: defaultChoice(providers.entries.value.filter { it.ready && it.definition.models.isNotEmpty() })
    if (providers.defaultModel == null && !choice.isMock) providers.defaultModel = choice.providerId to choice.modelId
    val creation = runtime.command(buildJsonObject {
        put("action", "conversationCreate")
        putJsonObject("metadata") { parent?.let { put("parentConversationID", identifier(it)) } }
    }) as JsonObject
    val number = ((creation["reference"] as? JsonObject)?.get("conversationID") as? JsonPrimitive)?.intOrNull
        ?: throw HostError.Invalid("Conversation creation did not return its identity")
    val created = Session(number).apply {
        loaded = true
        this.parent = parent
        this.choice = choice
        remoteAgent = remote
        sessions[number] = this
    }
    remember(created)
    if (remote != null) save(created) {}
    if (parent == null) active = number
    OxLog.info("localHost.conversation.new", "conversation" to number, "provider" to choice.providerId, "model" to choice.modelId)
    return buildJsonObject {
        put("conversationId", identifier(number))
        put("temporary", false)
        put("model", remote?.let { binding -> binding.model?.let { "${it.provider}/${it.id}" } ?: "agent default" } ?: choice.modelId)
    }
}

internal suspend fun LocalHost.delete(session: Session): JsonElement {
    if (session.running) stop(session)
    (session.run as? Run.Active)?.job?.join()
    runtime.command(buildJsonObject {
        put("action", "applicationDelete")
        put("reference", reference(session.number))
    })
    sessions.remove(session.number)
    preferences.edit { remove("model.${session.number}") }
    files.forget(session.number)
    services.forget(session.number)
    ai.openox.ox.runtime.credentials.SecretInputs.clear(session.number)
    OxLog.info("localHost.conversation.deleted", "conversation" to session.number)
    return JsonObject(emptyMap())
}

internal suspend fun LocalHost.save(session: Session, change: kotlinx.serialization.json.JsonObjectBuilder.() -> Unit): JsonElement {
    ai.openox.ox.runtime.profile.ProfileRepositorySaveGate.debug.pass()
    runtime.command(buildJsonObject {
        put("action", "applicationSave")
        put("reference", reference(session.number))
        putJsonObject("metadata") {
            put("nativeProviderID", session.choice.providerId)
            session.parent?.let { put("parentConversationID", identifier(it)) }
            if (session.children.isNotEmpty()) putJsonArray("childConversationIDs") { session.children.forEach { add(identifier(it)) } }
            session.remoteAgent?.let { put("remoteAgent", REMOTE_JSON.encodeToJsonElement(ai.openox.ox.runtime.agent.connection.RemoteAgentBinding.serializer(), it)) }
        }
        change()
    })
    return JsonObject(emptyMap())
}

internal suspend fun LocalHost.load(session: Session) {
    if (session.loaded) return
    val context = runtime.command(buildJsonObject {
        put("action", "conversationContext")
        put("conversationID", session.number)
    }) as JsonObject
    session.messages = conversational(context["messages"])
    loadAnnotations(session)
    val item = (runtime.command(buildJsonObject {
        put("action", "applicationSummary")
        put("reference", reference(session.number))
    }) as JsonObject)["item"] as? JsonObject
    val modelId = ((item?.get("agent") as? JsonObject)?.get("model") as? JsonObject)?.text("modelId")
    val providerId = (item?.get("metadata") as? JsonObject)?.text("nativeProviderID")
    val kept = preferences.getString("model.${session.number}", null)?.let { runCatching { Json.parseToJsonElement(it) }.getOrNull() } as? JsonObject
    val keptProvider = kept?.text("providerId")
    val keptModel = kept?.text("modelId")
    if (keptProvider != null && keptModel != null) session.choice = Choice(keptProvider, keptModel, kept.text("effort")?.takeIf { effort ->
        providers.entry(keptProvider)?.definition?.let { provider -> provider.models.firstOrNull { it.id == keptModel }?.let { effort in efforts(provider, it) } } == true
    })
    else if (modelId != null && providerId != null) session.choice = Choice(providerId, modelId)
    val metadata = item?.get("metadata") as? JsonObject
    session.parent = metadata?.text("parentConversationID")?.let(::number)
    session.children = (metadata?.get("childConversationIDs") as? JsonArray).orEmpty().mapNotNull { (it as? JsonPrimitive)?.contentOrNull?.let(::number) }
    session.remoteAgent = remoteBinding(metadata)
    session.loaded = true
}

internal fun LocalHost.session(params: JsonObject): Session {
    val id = params.text("conversationId")
    val number = if (id == null) active ?: throw HostError.Rpc(INVALID_PARAMS, "no active conversation; create one with conversations.new")
    else number(id) ?: throw HostError.Rpc(INVALID_PARAMS, "unknown conversation: $id")
    active = number
    return sessions.getOrPut(number) { Session(number) }
}

internal fun LocalHost.reference(number: Int) = buildJsonObject {
    put("profileID", profileId)
    put("conversationID", number)
}

internal fun LocalHost.identifier(number: Int): String {
    val compact = profileId.replace("-", "").take(16) + "%016x".format(number.toLong())
    return listOf(compact.substring(0, 8), compact.substring(8, 12), compact.substring(12, 16), compact.substring(16, 20), compact.substring(20, 32))
        .joinToString("-").uppercase()
}

internal fun LocalHost.number(identifier: String): Int? {
    val compact = identifier.replace("-", "")
    if (compact.length != 32 || !compact.take(16).equals(profileId.replace("-", "").take(16), ignoreCase = true)) return null
    return compact.takeLast(16).toLongOrNull(16)?.takeIf { it in 0..Int.MAX_VALUE }?.toInt()
}

private val REMOTE_JSON = Json { ignoreUnknownKeys = true; explicitNulls = false }

internal fun remoteBinding(metadata: JsonObject?): ai.openox.ox.runtime.agent.connection.RemoteAgentBinding? =
    (metadata?.get("remoteAgent") as? JsonObject)?.let { runCatching { REMOTE_JSON.decodeFromJsonElement(ai.openox.ox.runtime.agent.connection.RemoteAgentBinding.serializer(), it) }.getOrNull() }

/** Host conversation IDs for an agent's conversations, from each conversation's remoteAgent metadata, as iOS summaries. */
internal suspend fun LocalHost.remoteConversations(endpoint: String): Map<String, String> {
    val known = mutableMapOf<String, String>()
    var cursor: JsonElement = JsonNull
    do {
        val page = runtime.command(buildJsonObject {
            put("action", "applicationList")
            put("limit", LIST_PAGE)
            put("listCursor", cursor)
        }) as JsonObject
        (page["items"] as? JsonArray).orEmpty().forEach { item ->
            val fields = item as? JsonObject ?: return@forEach
            val number = ((fields["reference"] as? JsonObject)?.get("conversationID") as? JsonPrimitive)?.intOrNull ?: return@forEach
            val binding = remoteBinding(fields["metadata"] as? JsonObject) ?: return@forEach
            if (binding.endpoint == endpoint) binding.conversationID?.let { known.putIfAbsent(it, identifier(number)) }
        }
        cursor = page["next"] ?: JsonNull
    } while (cursor !is JsonNull)
    return known
}

/** Non-system pi messages, as the iOS projection skips system messages. */
internal fun LocalHost.conversational(messages: kotlinx.serialization.json.JsonElement?): List<JsonObject> =
    (messages as? JsonArray).orEmpty().filterIsInstance<JsonObject>().filter { it.text("role") != "system" }

/**
 * The session's conversation document: committed messages plus the interrupted or streaming reply, decorated by stored
 * turn annotations, as iOS Conversation.document. Reprojected on each read.
 */
internal fun LocalHost.document(session: Session): ai.openox.ox.runtime.conversations.ConversationDocument {
    val catalog = skills.all
    val turns = ai.openox.ox.runtime.durable.DurableConversationProjection.turns(
        session.messages,
        session.interrupted ?: session.live,
        "pi:$profileId:${session.number}",
        session.annotations,
        session.running,
        session.progress.groupBy({ it.first }, { it.second }),
    ) { intent ->
        catalog.firstNotNullOfOrNull { skill ->
            val argument = when {
                intent == skill.instructions -> ""
                intent.startsWith(skill.instructions + "\n\n") -> intent.removePrefix(skill.instructions + "\n\n")
                else -> return@firstNotNullOfOrNull null
            }
            ai.openox.ox.runtime.conversations.UserSkillInvocation(buildJsonObject {
                put("name", skill.name)
                put("description", skill.description)
                put("instructions", skill.instructions)
            }, argument)
        }
    }
    return if (session.running) ai.openox.ox.runtime.conversations.ConversationDocument(turns) else ai.openox.ox.runtime.conversations.ConversationDocument.restoring(turns)
}

/** The transcript blocks clients render, as iOS Conversation.transcript. */
internal fun LocalHost.blocks(session: Session): JsonArray = JsonArray(document(session).projection.map { it.json() })

/** Reloads the stored turn annotations that decorate this conversation's projection. */
internal suspend fun LocalHost.loadAnnotations(session: Session) {
    val entries = runCatching {
        (runtime.command(buildJsonObject {
            put("action", "applicationLoad")
            put("reference", reference(session.number))
        }) as? JsonObject)?.get("entries") as? JsonArray
    }.getOrNull().orEmpty()
    session.annotations = ai.openox.ox.runtime.durable.DurableConversationProjection.annotations(entries)
}

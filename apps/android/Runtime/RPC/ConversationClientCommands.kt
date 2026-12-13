package ai.openox.ox.runtime.rpc

import ai.openox.ox.android.remote.HostError
import ai.openox.ox.runtime.conversations.UserInputField
import ai.openox.ox.diagnostics.OxLog
import ai.openox.ox.runtime.LocalHost
import ai.openox.ox.runtime.conversations.completeState
import ai.openox.ox.runtime.LocalHost.Companion.INVALID_PARAMS
import ai.openox.ox.runtime.LocalHost.Ending
import ai.openox.ox.runtime.LocalHost.Session
import ai.openox.ox.runtime.conversations.blocks
import ai.openox.ox.runtime.conversations.definition
import ai.openox.ox.runtime.conversations.document
import ai.openox.ox.runtime.conversations.forkRemote
import ai.openox.ox.runtime.conversations.identifier
import ai.openox.ox.runtime.conversations.load
import ai.openox.ox.runtime.conversations.model
import ai.openox.ox.runtime.conversations.reference
import ai.openox.ox.runtime.conversations.remember
import ai.openox.ox.runtime.conversations.save
import ai.openox.ox.runtime.conversations.start
import ai.openox.ox.runtime.durable.fork
import ai.openox.ox.runtime.agent.connection.RemoteGitRepository
import ai.openox.ox.runtime.agent.connection.RemoteGitSummary
import kotlinx.serialization.builtins.ListSerializer
import kotlinx.serialization.json.contentOrNull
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
import ai.openox.ox.runtime.status

internal suspend fun LocalHost.view(session: Session, completeHistory: Boolean = false): JsonElement {
    if (completeHistory) completeState(session) else load(session)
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
                session.queue.submissions.forEach { queued ->
                    addJsonObject {
                        put("id", queued.id.rawValue)
                        put("text", queued.text)
                        putJsonArray("attachments") {}
                    }
                }
            }
            putJsonArray("services") { services.attached(session.number).sorted().forEach { add(it) } }
            contextFill(session)?.let { putJsonObject("contextFill") { put("used", it.used); put("limit", it.limit) } }
            put("agentName", session.remoteAgent?.let { remoteAgents.displayName(it.endpoint) } ?: ai.openox.ox.platform.Device.localAgentName)
            session.remoteAgent?.repositories?.let { repositories ->
                put("repositories", REPOSITORY_JSON.encodeToJsonElement(ListSerializer(RemoteGitRepository.serializer()), repositories))
            }
            session.remoteAgent?.let { it.cwd ?: it.folder }?.let { put("workingDirectory", it) }
        }
    }
}

/** The last measured request against the model's context window, as iOS Conversation.latestContextFill. */
private fun LocalHost.contextFill(session: Session): ai.openox.ox.runtime.conversations.ConversationUsage.ContextFill? {
    val remote = session.remoteAgent
    val contextWindow = if (remote == null) definition(session.choice)?.contextTokens ?: if (session.choice.isMock) MOCK_CONTEXT_WINDOW else null
        else remoteAgents.models[remote.endpoint]?.firstOrNull { it.reference == remote.model }?.contextWindow
    return ai.openox.ox.runtime.conversations.ConversationUsage.latestContextFill(document(session).turns, contextWindow)
}

private const val MOCK_CONTEXT_WINDOW = 200_000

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

/** The user turns at or before [blockId]'s turn, as iOS ConversationDocument.lastUserTurn(through:). */
private fun LocalHost.userTurns(session: Session, blockId: String): List<ai.openox.ox.runtime.conversations.UserTurn> {
    val document = document(session)
    val index = document.turnIndex(blockId) ?: throw HostError.Rpc(INVALID_PARAMS, "unknown block: $blockId")
    return document.turns.take(index + 1).filterIsInstance<ai.openox.ox.runtime.conversations.Turn.User>().map { it.turn }
}

private suspend fun LocalHost.forked(session: Session, beforeUser: Int, command: String, remoteAgent: ai.openox.ox.runtime.agent.connection.RemoteAgentBinding? = null): Session {
    completeState(session)
    if (session.running) throw HostError.Rpc(INVALID_PARAMS, "Wait for the reply to finish before using $command")
    val title = (runtime.command(buildJsonObject {
        put("action", "applicationSummary")
        put("reference", reference(session.number))
    }) as? JsonObject)?.let { ((it["item"] as? JsonObject)?.get("presentation") as? JsonObject)?.text("title") }
    val number = fork(session.number, beforeUser, title)
    val branched = sessions.getOrPut(number) { Session(number) }.apply { choice = session.choice }
    remember(branched)
    load(branched)
    if (remoteAgent != null) {
        branched.remoteAgent = remoteAgent
        save(branched) {}
    }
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
    completeState(session)
    val blockId = params.text("blockId").orEmpty()
    val users = userTurns(session, blockId).size
    val remote = session.remoteAgent?.let {
        val document = document(session)
        val target = document.turnIndex(blockId) ?: throw HostError.Rpc(INVALID_PARAMS, "unknown block: $blockId")
        try { forkRemote(session, document.turns.take(target + 1)) } catch (error: ai.openox.ox.runtime.agent.connection.RemoteAgentError) {
            OxLog.error("conversation.remote.forkFailed", error, "conversation" to session.number)
            throw HostError.Rpc(INVALID_PARAMS, ai.openox.ox.platform.models.L10n.string("Couldn't branch: %@").replace("%@", error.message.orEmpty()))
        }
    }
    val branched = forked(session, users, "branch", remote)
    return buildJsonObject { put("conversationId", identifier(branched.number)) }
}

internal suspend fun LocalHost.handleEditConversation(session: Session, params: JsonObject, text: String): JsonElement {
    completeState(session)
    val turns = userTurns(session, params.text("blockId").orEmpty())
    val cut = turns.lastIndex.takeIf { it >= 0 } ?: throw HostError.Rpc(INVALID_PARAMS, "cannot rerun from block ${params.text("blockId")}")
    if (text.isBlank()) throw HostError.Rpc(INVALID_PARAMS, "provide a message")
    val replacement = forked(session, cut, "edit")
    start(replacement, text)
    return buildJsonObject { put("conversationId", identifier(replacement.number)) }
}

internal suspend fun LocalHost.handleRetryFailedConversation(session: Session): JsonElement {
    completeState(session)
    if (session.running || session.ending !is Ending.Failed) throw HostError.Rpc(INVALID_PARAMS, "the last reply did not fail")
    OxLog.info("localHost.retryFailed", "conversation" to session.number)
    start(session, null)
    return buildJsonObject { put("conversationId", identifier(session.number)) }
}

internal fun LocalHost.handleCancelQueuedConversation(session: Session, params: JsonObject): JsonElement {
    val id = params.text("blockId").orEmpty()
    val queued = session.queue.submission(id) ?: throw HostError.Rpc(INVALID_PARAMS, "unknown queued message: $id")
    session.queue.take(queued.id)
    OxLog.info("localHost.cancelQueued", "conversation" to session.number, "remaining" to session.queue.count)
    return JsonObject(emptyMap())
}

/** Usage totals, context fill and the last request's context layout, as iOS ProfileProtocol.handleConversationUsage. */
internal suspend fun LocalHost.usage(session: Session): JsonElement {
    completeState(session)
    val turns = document(session).turns
    val usage = ai.openox.ox.runtime.conversations.ConversationUsage(turns)
    val remote = session.remoteAgent
    val fill = contextFill(session)
    val layout = runCatching { contextLayout(session) }
        .onFailure { OxLog.info("localHost.conversation.usage.layoutUnavailable", it, "conversation" to session.number) }
        .getOrNull()?.scaled(fill?.used)
    OxLog.info("localHost.conversation.usage", "conversation" to session.number, "calls" to usage.total.calls, "models" to usage.models.size, "layout" to (layout != null))
    return buildJsonObject {
        put("complete", true)
        put("agentName", remote?.let { remoteAgents.displayName(it.endpoint) } ?: ai.openox.ox.platform.Device.localAgentName)
        put("total", tally(usage.total))
        putJsonArray("models") {
            usage.models.forEach { (model, tally) -> add(buildJsonObject { put("model", model); put("tally", tally(tally)) }) }
        }
        put("compactions", usage.compactions)
        fill?.let { putJsonObject("contextFill") { put("used", it.used); put("limit", it.limit) } }
        layout?.let { value ->
            putJsonArray("layout") {
                value.categories.forEach { entry ->
                    add(buildJsonObject {
                        put("id", entry.id.raw)
                        put("tokens", entry.tokens)
                        entry.parts?.let { parts ->
                            putJsonArray("parts") { parts.forEach { add(buildJsonObject { put("label", it.label); put("tokens", it.tokens) }) } }
                        }
                    })
                }
            }
        }
    }
}

private fun tally(value: ai.openox.ox.runtime.conversations.ConversationUsage.Tally) = buildJsonObject {
    put("calls", value.calls)
    put("unreported", value.unreported)
    put("failed", value.failed)
    put("input", value.input)
    put("cachedInput", value.cachedInput)
    value.cacheWriteInput?.let { put("cacheWriteInput", it) }
    put("output", value.output)
    value.cost?.let { put("cost", it.raw) }
    put("costTotal", value.costTotal)
    put("costedCalls", value.costedCalls)
}

/** Asks the remote agent or the on-device runtime what the last request held, as iOS Conversation.contextLayout. */
private suspend fun LocalHost.contextLayout(session: Session): ai.openox.ox.runtime.conversations.ContextLayout {
    val remote = session.remoteAgent
    val value = if (remote != null) {
        val conversationID = remote.conversationID ?: throw IllegalStateException("The agent conversation isn't open yet")
        remoteAgents.client(remote.endpoint).call("conversations.context", buildJsonObject { put("id", conversationID) }, timeoutMs = 10_000)
    } else runtime.command(buildJsonObject {
        put("action", "conversationContext")
        put("conversationID", session.number)
        put("layout", true)
    })
    return ai.openox.ox.runtime.conversations.ContextLayout.decode(value)
}

/** Live git status, a file's diff or a branch switch from the remote agent for a repository the conversation reported, as iOS Conversation.remoteRepositoryStatus. */
internal suspend fun LocalHost.handleConversationRepository(session: Session, params: JsonObject, method: String): JsonElement {
    load(session)
    val binding = session.remoteAgent ?: throw HostError.Rpc(INVALID_PARAMS, "This conversation isn't on a remote agent")
    val conversationID = binding.conversationID ?: throw HostError.Rpc(INVALID_PARAMS, "The agent conversation isn't open yet")
    val root = (params["root"] as? JsonPrimitive)?.contentOrNull?.takeIf { root -> binding.repositories.orEmpty().any { it.root == root } }
        ?: throw HostError.Rpc(INVALID_PARAMS, "This conversation has no repository at that root")
    if (method == "repositories.switch" && session.running) throw HostError.Rpc(INVALID_PARAMS, "Wait for the reply to finish before switching branches")
    val request = buildJsonObject {
        put("id", conversationID)
        put("root", root)
        (params["path"] as? JsonPrimitive)?.contentOrNull?.let { put("path", it) }
        (params["branch"] as? JsonPrimitive)?.contentOrNull?.let { put("branch", it) }
    }
    val result = remoteAgents.client(binding.endpoint).call(method, request, timeoutMs = if (method == "repositories.switch") 20_000 else 10_000)
    OxLog.info("localHost.conversation.repository", "conversation" to session.number, "method" to method)
    if (method != "repositories.diff") (result as? JsonObject)?.let { status -> updateRemoteSummary(session, root, status) }
    return result
}

private fun updateRemoteSummary(session: Session, root: String, status: JsonObject) {
    fun int(key: String) = (status[key] as? JsonPrimitive)?.contentOrNull?.toIntOrNull() ?: 0
    val summary = RemoteGitSummary((status["branch"] as? JsonPrimitive)?.contentOrNull, int("ahead"), int("behind"), int("changes"),
        (status["checkedAt"] as? JsonPrimitive)?.contentOrNull.orEmpty())
    val binding = session.remoteAgent ?: return
    session.remoteAgent = binding.copy(repositories = binding.repositories?.map { if (it.root == root) it.copy(summary = summary) else it })
}

private val REPOSITORY_JSON = Json { explicitNulls = false }

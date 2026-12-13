package ai.openox.ox.runtime.conversations

import ai.openox.ox.diagnostics.OxLog
import ai.openox.ox.platform.models.L10n
import ai.openox.ox.runtime.LocalHost
import ai.openox.ox.runtime.LocalHost.Ending
import ai.openox.ox.runtime.LocalHost.Run
import ai.openox.ox.runtime.LocalHost.Session
import ai.openox.ox.runtime.agent.configuration
import ai.openox.ox.runtime.agent.connection.AgentModelReference
import ai.openox.ox.runtime.agent.connection.RemoteAgentBinding
import ai.openox.ox.runtime.agent.connection.RemoteGitRepository
import ai.openox.ox.runtime.agent.connection.RemoteAgentClient
import ai.openox.ox.runtime.agent.connection.RemoteAgentError
import ai.openox.ox.runtime.agent.connection.RemoteAgentInbound
import java.util.UUID
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.addJsonObject
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonArray
import kotlinx.serialization.json.putJsonObject

/**
 * Runs a turn on the conversation's remote agent, as iOS Conversation+RemoteAgent: opens or creates the agent
 * conversation with Ox's context and execute tool, sends the message, streams pi events into the session, answers
 * tools.call and prompts, and records the request and reply as native turns.
 */
internal suspend fun LocalHost.runRemote(session: Session, text: String?, attachments: List<String>) {
    val started = System.nanoTime()
    var outcome = "failed"
    val binding = session.remoteAgent ?: return
    val client = remoteAgents.client(binding.endpoint)
    var conversationID: String? = binding.conversationID
    try {
        val catalog = catalog.await()
        runtime.command(buildJsonObject {
            put("action", "attach")
            put("conversationID", session.number)
            put("config", configuration(session.choice, catalog))
        })
        val composed = runtime.command(buildJsonObject {
            put("action", "composeContext")
            put("promptState", configuration(session.choice, catalog)["promptState"] ?: JsonObject(emptyMap()))
            put("turnState", turnState(session.number, catalog))
            put("conversationID", session.number)
        }) as? JsonObject
        val context = buildJsonObject {
            putJsonObject("sections") { (composed?.get("sections") as? JsonObject).orEmpty().forEach { (key, value) -> put("ox_$key", value) } }
        }
        val tools = buildJsonArray {
            addJsonObject {
                put("name", catalog.tool.text("name"))
                put("description", catalog.tool.text("description"))
                put("parameters", catalog.tool["parameters"] ?: JsonObject(emptyMap()))
            }
        }
        val id = openRemote(session, client, context, tools)
        conversationID = id
        val inbound = client.inbound(id)
        client.setToolHandler(id) { params -> callRemoteTool(session.number, params) }
        try {
            val request = text?.let { requestText ->
                val noted = (listOf(requestText) + attachments.map { "[Attachment: /$it]" }).joinToString("\n")
                val user = buildJsonObject {
                    put("role", "user")
                    putJsonArray("content") {
                        addJsonObject {
                            put("type", "text")
                            put("text", noted)
                        }
                    }
                    put("timestamp", System.currentTimeMillis())
                }
                withContext(serial) { session.messages += user }
                recordRemoteTurn(session, listOf(user), userIntent = requestText)
                buildJsonObject {
                    put("id", id)
                    put("text", noted)
                    put("context", context)
                    put("messageId", UUID.randomUUID().toString())
                }
            }
            val sent = request?.let { client.call("conversations.send", it) as? JsonObject }
            outcome = if (sent?.text("disposition") == "handled") "done" else consumeRemote(session, client, id, inbound, context, tools)
        } finally {
            client.setToolHandler(id, null)
            client.close(id)
        }
        session.ending = when (outcome) {
            "done" -> null
            "aborted" -> Ending.Stopped
            else -> Ending.Failed(outcome)
        }
    } catch (error: CancellationException) {
        conversationID?.let { id -> withContext(NonCancellable) { runCatching { client.call("conversations.stop", buildJsonObject { put("id", id) }, 15_000) } } }
        session.ending = Ending.Stopped
        throw error
    } catch (error: Exception) {
        session.ending = Ending.Failed(error.message?.lineSequence()?.firstOrNull() ?: "The agent did not answer")
    } finally {
        withContext(NonCancellable + serial) {
            session.interrupted = session.live?.takeIf { session.ending is Ending.Stopped && it.text().isNotEmpty() }
            session.live = null
            session.run = Run.Idle
            refreshHistoryAfterRun(session)
            settleModelSelectionChange(session, succeeded = session.ending == null)
        }
        OxLog.info("conversation.remote.finished", "conversation" to session.number, "endpoint" to binding.endpoint, "outcome" to outcome,
            "durationMs" to (System.nanoTime() - started) / 1_000_000)
    }
    val next = session.queue.next ?: return
    if (session.ending != null) return
    session.queue.take(next.id)
    start(session, next.text, next.attachments)
}

/** Stops the agent's running turn; the inbound stream then settles as aborted, as iOS RemoteSession.requestStop. */
internal suspend fun LocalHost.stopRemote(session: Session) {
    val id = session.remoteAgent?.conversationID ?: return
    runCatching { remoteAgents.client(session.remoteAgent!!.endpoint).call("conversations.stop", buildJsonObject { put("id", id) }, 15_000) }
        .onFailure { OxLog.warning("conversation.remote.stopFailed", it, "conversation" to session.number) }
}

private suspend fun LocalHost.openRemote(session: Session, client: RemoteAgentClient, context: JsonObject, tools: JsonArray): String {
    val binding = session.remoteAgent!!
    binding.conversationID?.let { id ->
        if (client.isOpen(id)) return id
        val opened = client.call("conversations.open", buildJsonObject {
            put("id", id)
            put("context", context)
            put("tools", tools)
            put("omitMessages", true)
        }) as? JsonObject
        client.markOpen(id, (opened?.get("seq") as? JsonPrimitive)?.intOrNull ?: binding.lastSeq ?: 0)
        return id
    }
    val created = client.call("conversations.new", buildJsonObject {
        put("context", context)
        put("tools", tools)
        binding.folder?.let { put("cwd", it) }
        binding.model?.let { model -> putJsonObject("model") { put("provider", model.provider); put("id", model.id) } }
        binding.thinkingLevel?.let { put("thinkingLevel", it) }
    }) as? JsonObject
    val id = created?.text("id") ?: throw RemoteAgentError.invalidResponse("conversations.new")
    client.markOpen(id, 0)
    val model = binding.model ?: (created["model"] as? JsonObject)?.let { fields ->
        fields.text("provider")?.let { provider -> fields.text("id")?.let { AgentModelReference(provider, it) } }
    }
    withContext(serial) {
        session.remoteAgent = binding.copy(conversationID = id, cwd = created.text("cwd"), model = model)
        save(session) {}
    }
    OxLog.info("conversation.remote.created", "conversation" to session.number, "agentConversation" to id)
    return id
}

/** Applies pi events to the session until the agent settles, reattaching after a dropped connection, as iOS consumeRemote. */
private suspend fun LocalHost.consumeRemote(session: Session, client: RemoteAgentClient, id: String, inbound: Flow<RemoteAgentInbound>, context: JsonObject, tools: JsonArray): String {
    val reply = mutableListOf<JsonObject>()
    val events = ai.openox.ox.runtime.agent.connection.RemoteAgentEvents()
    var lastSeq = client.latestSeq(id)
    val answered = mutableSetOf<String>()
    var result: String? = null
    inbound.first { message ->
        when (message) {
            is RemoteAgentInbound.Event -> {
                val seq = message.seq
                if (seq != null && seq <= (lastSeq ?: 0)) return@first false
                if (seq != null) lastSeq = seq
                val event = message.event as? JsonObject ?: return@first false
                recordRemoteRepository(session, event)
                val change = events.receive(event)
                change.live?.let { withContext(serial) { session.live = it } }
                change.finished?.let { finished ->
                    reply += finished
                    withContext(serial) {
                        session.messages += finished
                        if (finished.text("role") == "assistant") {
                            session.streamed = session.live
                            session.live = null
                        }
                    }
                }
                (change.progress as? ai.openox.ox.runtime.agent.connection.RemoteAgentEvents.Progress.Settled)?.let { settled ->
                    val failed = events.lastAssistant?.takeIf { it.text("stopReason") == "error" }
                    result = when {
                        settled.aborted -> "aborted"
                        failed != null -> ai.openox.ox.runtime.agent.connection.RemoteAgentEvents.modelFailure(
                            failed, remoteAgents.displayName(client.endpoint), session.remoteAgent?.model?.provider,
                        )
                        else -> "done"
                    }
                }
                result != null
            }
            is RemoteAgentInbound.Prompt -> {
                val promptId = message.params.text("promptId")
                if (promptId != null && answered.add(promptId)) scope.launch { answerRemotePrompt(session.number, client, id, message.params) }
                false
            }
            is RemoteAgentInbound.Changed -> {
                if (message.params.text("state") != "exited") return@first false
                result = message.params.text("error") ?: "The agent process exited"
                true
            }
            is RemoteAgentInbound.Disconnected -> {
                if (client.isOpen(id)) return@first false
                result = reattach(client, id, context, tools, lastSeq)
                result != null
            }
        }
    }
    if (reply.isNotEmpty()) recordRemoteTurn(session, reply, userIntent = null)
    if (lastSeq != null) withContext(serial) { session.remoteAgent = session.remoteAgent?.copy(lastSeq = lastSeq) }
    return result ?: "aborted"
}

/** Keeps the repositories a git_repository event reports on the binding, as iOS Conversation.recordRemoteRepository. */
private suspend fun LocalHost.recordRemoteRepository(session: Session, event: JsonObject) {
    if (event.text("type") != "git_repository") return
    val value = event["repository"] as? JsonObject ?: return
    val repository = runCatching { REPOSITORY_JSON.decodeFromJsonElement(RemoteGitRepository.serializer(), value) }.getOrElse {
        OxLog.warning("conversation.remote.repositoryUndecodable", "conversation" to session.number)
        return
    }
    withContext(serial) {
        val binding = session.remoteAgent ?: return@withContext
        val existing = binding.repositories.orEmpty()
        val repositories = if (existing.any { it.root == repository.root }) existing.map { if (it.root == repository.root) repository else it } else existing + repository
        session.remoteAgent = binding.copy(repositories = repositories)
        OxLog.info("conversation.remote.repository", "conversation" to session.number, "count" to repositories.size)
    }
}

private val REPOSITORY_JSON = kotlinx.serialization.json.Json { ignoreUnknownKeys = true }

/** Reopens the agent conversation after a disconnect and replays missed events; returns a failure when they are lost. */
private suspend fun reattach(client: RemoteAgentClient, id: String, context: JsonObject, tools: JsonArray, since: Int?): String? {
    fun JsonObject.text(key: String) = (this[key] as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull
    repeat(REATTACH_ATTEMPTS) { attempt ->
        client.awaitRetry()
        try {
            val opened = client.call("conversations.open", buildJsonObject {
                put("id", id)
                put("context", context)
                put("tools", tools)
                put("omitMessages", true)
                since?.let { put("since", it) }
            }) as? JsonObject
            client.markOpen(id, (opened?.get("seq") as? JsonPrimitive)?.intOrNull ?: 0)
            val replay = opened?.text("replay")
            val running = opened?.text("state") == "running"
            OxLog.info("conversation.remote.reattached", "agentConversation" to id, "attempt" to attempt + 1, "replay" to replay, "running" to running)
            return if (replay == "gap" && !running) L10n.string("The agent finished or restarted while Ox was away, so the end of this reply couldn't be shown. Send a message to continue.") else null
        } catch (error: RemoteAgentError) {
            OxLog.info("conversation.remote.reattachRetry", error, "agentConversation" to id, "attempt" to attempt + 1)
        }
    }
    return "The agent disconnected"
}

/** Runs Ox's execute tool for the agent and returns pi-ai tool result content, as iOS callRemoteTool. */
private suspend fun LocalHost.callRemoteTool(conversation: Int, params: JsonObject): JsonElement {
    if (params.text("name") != ai.openox.ox.runtime.vm.ToolCatalog.EXECUTE) return buildJsonObject {
        putJsonArray("content") { addJsonObject { put("type", "text"); put("text", "Unknown Ox tool ${params.text("name")}") } }
        put("isError", true)
    }
    val result = tools.await().execute(conversation, params["args"] as? JsonObject ?: JsonObject(emptyMap()))
    return buildJsonObject {
        put("content", result["content"] ?: JsonArray(emptyList()))
        put("isError", result["isError"] ?: JsonPrimitive(false))
    }
}

/** Answers an agent confirm, select or input prompt in Ox, as iOS answerRemotePrompt. */
private suspend fun LocalHost.answerRemotePrompt(conversation: Int, client: RemoteAgentClient, id: String, params: JsonObject) {
    val promptId = params.text("promptId") ?: return
    val body = listOfNotNull(params.text("title"), params.text("message")).filter { it.isNotEmpty() }.joinToString("\n\n")
    val response = buildJsonObject {
        put("id", id)
        put("promptId", promptId)
        when (params.text("method")) {
            "confirm" -> {
                val allow = L10n.string("Allow")
                put("confirmed", ask(conversation, body, listOf(allow, L10n.string("Deny")), allowsCustomAnswer = false, approval = true) == allow)
            }
            "select" -> {
                val options = (params["options"] as? JsonArray).orEmpty().mapNotNull { (it as? JsonPrimitive)?.contentOrNull }
                put("value", ask(conversation, body, options, allowsCustomAnswer = false).orEmpty())
            }
            else -> put("value", ask(conversation, body, emptyList(), allowsCustomAnswer = true).orEmpty())
        }
    }
    runCatching { client.call("conversations.respond", response) }
        .onFailure { OxLog.error("conversation.remote.respondFailed", it, "conversation" to conversation) }
}

/**
 * Records remote messages as a native turn entry so the transcript survives restarts. The user turn is iOS-decodable;
 * replies carry only their turn identity, so iOS rebuilds them from the recorded messages.
 */
private suspend fun LocalHost.recordRemoteTurn(session: Session, messages: List<JsonObject>, userIntent: String?) {
    val turnId = UUID.randomUUID().toString().uppercase()
    val turn = if (userIntent != null) buildJsonObject {
        put("id", turnId)
        put("type", "user")
        putJsonObject("user") {
            put("intent", userIntent)
            putJsonArray("attachments") {}
            put("at", System.currentTimeMillis() / 1000.0 - APPLE_REFERENCE_EPOCH)
        }
    } else buildJsonObject { put("id", turnId) }
    runCatching {
        runtime.command(buildJsonObject {
            put("action", "conversationRecord")
            put("conversationID", session.number)
            putJsonArray("entries") {
                addJsonObject {
                    put("kind", "ox.native.turn")
                    putJsonObject("data") { put("turn", turn) }
                    put("model", JsonArray(messages))
                }
            }
        })
    }.onFailure { OxLog.error("conversation.remote.recordFailed", it, "conversation" to session.number) }
}

/** Asks the agent to copy its conversation through the last reply in [turns], returning the fork's binding, as iOS Conversation.forkRemote. */
internal suspend fun LocalHost.forkRemote(session: Session, turns: List<Turn>): RemoteAgentBinding {
    val binding = session.remoteAgent
    val conversationID = binding?.conversationID ?: throw RemoteAgentError(L10n.string("This conversation hasn't reached the agent yet."))
    val reply = turns.asReversed().firstNotNullOfOrNull { turn ->
        (turn as? Turn.Agent)?.turn?.generations?.lastOrNull { it.assistantMessage != null }?.assistantMessage
    } ?: throw RemoteAgentError(L10n.string("There's no reply to branch from yet."))
    val forked = try {
        remoteAgents.client(binding.endpoint).call("conversations.fork", buildJsonObject {
            put("id", conversationID)
            put("through", reply.timestamp)
        }, 30_000) as? JsonObject
    } catch (error: RemoteAgentError) {
        if (error.code != RemoteAgentError.METHOD_NOT_FOUND_CODE) throw error
        throw RemoteAgentError(L10n.string("Update ox on %@ to branch this conversation.").replace("%@", remoteAgents.displayName(binding.endpoint)))
    }
    val forkID = (forked?.get("id") as? JsonPrimitive)?.contentOrNull ?: throw RemoteAgentError.invalidResponse("conversations.fork")
    OxLog.info("conversation.remote.forked", "conversation" to session.number, "remote" to conversationID, "fork" to forkID)
    return binding.copy(conversationID = forkID, cwd = (forked["cwd"] as? JsonPrimitive)?.contentOrNull ?: binding.cwd, lastSeq = null, detached = null)
}

/** Creates the binding for a new conversation on a remote agent, as iOS Conversation.selectAgent. */
internal fun LocalHost.remoteBindingFor(endpoint: String, provider: String?, model: String?): RemoteAgentBinding {
    val reference = if (provider != null && model != null) AgentModelReference(provider, model) else remoteAgents.newConversationModel(endpoint)
    return RemoteAgentBinding(endpoint = endpoint, model = reference)
}

private const val REATTACH_ATTEMPTS = 5
private const val APPLE_REFERENCE_EPOCH = 978_307_200.0

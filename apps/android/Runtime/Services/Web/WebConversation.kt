package ai.openox.ox.runtime.services.web

import ai.openox.ox.diagnostics.OxLog
import ai.openox.ox.platform.models.jsonString
import ai.openox.ox.runtime.agent.llm.LLMFailureKind
import ai.openox.ox.runtime.services.ServiceDefinition
import ai.openox.ox.runtime.services.flag
import ai.openox.ox.runtime.services.string
import ai.openox.ox.runtime.vm.OxFunctionError
import java.security.MessageDigest
import java.util.UUID
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.intOrNull

/**
 * One website conversation on its own service page: submit once, read append-only events, cancel, and continue only
 * with the same model, account and options, as iOS WebConversation. The website's native IDs never reach the caller.
 */
class WebConversation private constructor(
    val id: String,
    val owner: Owner,
    val service: ServiceDefinition,
    private val pages: Pages,
    private val pageId: String,
    private val frameId: String,
    private val navigationGeneration: Int,
    internal val selectedSession: JsonObject?,
    internal val initialPageURL: String,
) {
    sealed interface Owner {
        data class Conversation(val id: Int) : Owner
        data object Client : Owner
    }

    /** The page operations a website conversation needs, implemented by ServiceTools. */
    interface Pages {
        val pageOwner: Int
        suspend fun open(service: ServiceDefinition, url: String): Pair<String, String>
        suspend fun generation(pageId: String): Int?
        suspend fun run(service: ServiceDefinition, frameId: String, action: String, input: JsonObject): JsonElement
        suspend fun evaluate(frameId: String, script: String): JsonElement
        suspend fun close(pageId: String)
    }

    private sealed interface State {
        data object Ready : State
        data object Submitting : State
        data class Responding(val submission: String, val continuation: Boolean) : State
        data class Idle(val submission: String, val continuation: Boolean) : State
        data object Closed : State
    }

    private class Submission(val nativeID: String) {
        val eventDigests = mutableListOf<String>()
        var text = ""
        var terminal = false
    }

    private var state: State = State.Ready
    private var lastUsed = System.currentTimeMillis()
    private var activeSince = System.currentTimeMillis()
    private var conversationRef: String? = null
    private val submissions = LinkedHashMap<String, Submission>()
    private var modelID: JsonElement? = null
    private var accountID: JsonElement? = null
    private var options: JsonElement? = null

    val isBusy: Boolean get() = state is State.Submitting || state is State.Responding
    private val continuation: Boolean get() = when (val current = state) {
        is State.Responding -> current.continuation
        is State.Idle -> current.continuation
        else -> false
    }
    private val latestSubmission: String? get() = when (val current = state) {
        is State.Responding -> current.submission
        is State.Idle -> current.submission
        else -> null
    }

    fun isExpired(now: Long = System.currentTimeMillis()): Boolean =
        if (isBusy) now - activeSince > 3_600_000 else now - lastUsed > 600_000

    suspend fun isCurrent(): Boolean = state != State.Closed && !isExpired() && pages.generation(pageId) == navigationGeneration

    private suspend fun checkPage() {
        if (!isCurrent()) {
            close("pageChanged")
            throw WebsiteProviderError("Website conversation interrupted or expired; the request was not resubmitted", LLMFailureKind.Network)
        }
    }

    private suspend fun invoke(actionID: String, args: JsonObject): JsonElement {
        checkPage()
        lastUsed = System.currentTimeMillis()
        val value = pages.run(service, frameId, actionID, args)
        checkPage()
        return value
    }

    suspend fun call(args: JsonObject, attachments: List<WebsiteAttachment> = emptyList()): JsonElement {
        WebConversationContract.validateInput(args, service)
        checkPage()
        return when (args.string("operation")) {
            "submit" -> submit(args, attachments)
            "read" -> read(args)
            "cancel" -> cancel(args)
            else -> throw WebsiteProviderError("Unknown website conversation operation")
        }
    }

    private suspend fun submit(args: JsonObject, attachments: List<WebsiteAttachment>): JsonElement {
        if (isBusy || submissions.size >= ModelServiceContract.MAXIMUM_SUBMISSIONS) {
            throw WebsiteProviderError("Website conversation is busy or its submission limit was reached")
        }
        val fields = args.toMutableMap()
        val messages = (fields["messages"] as? JsonArray).orEmpty().map { it as? JsonObject }
        val last = messages.lastOrNull()
        if (messages.isEmpty() || last?.string("role") !in setOf("user", "tool") || last?.string("text").isNullOrBlank()) {
            throw WebsiteProviderError("Website submission requires a final nonempty user or tool message", LLMFailureKind.UnsupportedInput)
        }
        val reference = (fields["conversationRef"] as? JsonPrimitive)?.takeIf { it.isString }?.content
        if (reference != null) {
            val latest = latestSubmission
            if (reference != id || !continuation || conversationRef == null || latest == null || submissions[latest]?.terminal != true ||
                fields["modelId"] != modelID || fields["accountId"] != accountID || fields["options"] != options ||
                !messages.all { it?.string("role") in setOf("user", "tool") }
            ) {
                throw WebsiteProviderError("Unknown, unsupported, or stale website conversation reference")
            }
            fields["conversationRef"] = conversationRef?.let(::JsonPrimitive) ?: JsonNull
        } else if (submissions.isNotEmpty()) {
            throw WebsiteProviderError("This page already owns a conversation")
        }
        val refs = (fields["attachments"] as? JsonArray).orEmpty()
        val matches = refs.size == attachments.size && refs.withIndex().all { (index, ref) ->
            val item = ref as? JsonObject
            (item?.get("id") as? JsonPrimitive)?.intOrNull == index && item.string("name") == attachments[index].name && item.string("mimeType") == attachments[index].mimeType
        }
        if (!matches) throw WebsiteProviderError("Website attachments do not match the staged files", LLMFailureKind.UnsupportedInput)
        state = State.Submitting
        activeSince = System.currentTimeMillis()
        try {
            if (attachments.isNotEmpty() && selectedSession != null) {
                val sessions = invoke(WebSessionContract.LIST_ACTION, JsonObject(emptyMap()))
                if ((sessions as? JsonArray)?.contains(selectedSession) != true) {
                    throw OxFunctionError("authentication_required", "The selected website session is no longer available. No files were staged. Inspect available sessions or request login. Do not switch accounts or automatically replay a submission.")
                }
            }
            WebsiteAttachmentTransfer.stage(attachments) { pages.evaluate(frameId, it) }
            val output = (invoke(WebConversationContract.ACTION_ID, JsonObject(fields)) as? JsonObject)?.toMutableMap()
            val localID = output?.get("submissionId")?.let { it as? JsonPrimitive }?.takeIf { it.isString }?.content
            val receivedRef = output?.get("conversationRef")?.let { it as? JsonPrimitive }?.takeIf { it.isString }?.content
            val canContinue = (output?.get("continuation") as? JsonPrimitive)?.takeIf { !it.isString }?.booleanOrNull
            if (output == null || (output["operation"] as? JsonPrimitive)?.content != "submit" || localID == null || receivedRef == null || canContinue == null) {
                throw WebsiteProviderError("Invalid website submission receipt; submission may have occurred")
            }
            conversationRef?.let { if (it != receivedRef) throw WebsiteProviderError("Website continuation changed conversation identity; submission may have occurred") }
            if (submissions.values.any { it.nativeID == localID }) throw WebsiteProviderError("Website reused a submission identity; submission may have occurred")
            val handle = UUID.randomUUID().toString().uppercase()
            submissions[handle] = Submission(localID)
            state = State.Responding(handle, canContinue)
            conversationRef = receivedRef
            modelID = fields["modelId"]
            accountID = fields["accountId"]
            options = fields["options"]
            output["submissionId"] = JsonPrimitive(handle)
            output["conversationRef"] = JsonPrimitive(id)
            OxLog.info("webConversation.submitted", "id" to id.take(8), "domain" to service.domain, "continuation" to canContinue)
            return JsonObject(output)
        } catch (error: Throwable) {
            close("submissionFailedOrUncertain")
            throw error
        }
    }

    private fun submissionArguments(args: JsonObject): Pair<String, JsonObject> {
        val handle = args.string("submissionId")
        val submission = handle?.let { submissions[it] } ?: throw WebsiteProviderError("Unknown website submission")
        return handle to JsonObject(args + ("submissionId" to JsonPrimitive(submission.nativeID)))
    }

    private suspend fun read(args: JsonObject): JsonElement {
        val (handle, fields) = submissionArguments(args)
        val after = (fields["after"] as? JsonPrimitive)?.intOrNull
        if (after == null || after > (submissions[handle]?.eventDigests?.size ?: 0)) throw WebsiteProviderError("Website read cursor skips unobserved events")
        try {
            val output = (invoke(WebConversationContract.ACTION_ID, fields) as? JsonObject)?.toMutableMap()
            val events = output?.get("events") as? JsonArray
            val submission = submissions[handle]
            if (output == null || (output["operation"] as? JsonPrimitive)?.content != "read" ||
                (output["conversationRef"] as? JsonPrimitive)?.content != conversationRef || events == null ||
                (output["nextCursor"] as? JsonPrimitive)?.intOrNull != after + events.size || events.size > 1000 ||
                submission == null || after > submission.eventDigests.size || after + events.size > 4096
            ) {
                throw WebsiteProviderError("Invalid website event cursor or conversation identity")
            }
            events.forEachIndexed { index, event ->
                val digest = MessageDigest.getInstance("SHA-256").digest(event.jsonString().toByteArray()).joinToString("") { "%02x".format(it) }
                val cursor = after + index
                if (cursor < submission.eventDigests.size) {
                    if (digest != submission.eventDigests[cursor]) throw WebsiteProviderError("Website revised a previously read event")
                    return@forEachIndexed
                }
                if (submission.terminal) throw WebsiteProviderError("Website emitted events after completion")
                val fieldsOf = event as? JsonObject
                when (fieldsOf?.string("type")) {
                    "text" -> {
                        val text = fieldsOf.string("text")
                        if (text == null || !text.startsWith(submission.text) || text.toByteArray().size > ModelServiceContract.MAXIMUM_RESPONSE_BYTES) {
                            throw WebsiteProviderError("Website revised published text or exceeded the response limit")
                        }
                        submission.text = text
                    }
                    "completed", "failed" -> submission.terminal = true
                    else -> throw WebsiteProviderError("Unknown website event")
                }
                submission.eventDigests += digest
            }
            val retained = submissions.values.sumOf { it.text.toByteArray().size }
            if (retained > ModelServiceContract.MAXIMUM_RETAINED_RESPONSE_BYTES) throw WebsiteProviderError("Website response history exceeded the retained size limit")
            if (submission.terminal && handle == latestSubmission) {
                state = State.Idle(handle, continuation && (events.lastOrNull() as? JsonObject)?.string("type") != "failed")
            }
            output["conversationRef"] = JsonPrimitive(id)
            return JsonObject(output)
        } catch (error: Throwable) {
            close("readFailed")
            throw error
        }
    }

    private suspend fun cancel(args: JsonObject): JsonElement {
        val (handle, fields) = submissionArguments(args)
        val value = invoke(WebConversationContract.ACTION_ID, fields) as? JsonObject
        if ((value?.get("operation") as? JsonPrimitive)?.content != "cancel") throw WebsiteProviderError("Invalid website cancellation receipt")
        if ((value["status"] as? JsonPrimitive)?.content == "cancelled" && handle == latestSubmission) state = State.Idle(handle, false)
        return value
    }

    fun ownsSubmission(handle: String): Boolean = handle in submissions

    suspend fun close(reason: String = "released") {
        if (state == State.Closed) return
        val wasBusy = isBusy
        state = State.Closed
        submissions.clear()
        registry?.remove(this)
        pages.close(pageId)
        OxLog.info("webConversation.closed", "id" to id.take(8), "domain" to service.domain, "reason" to reason, "busy" to wasBusy)
    }

    private var registry: WebConversations? = null

    /** Open website conversations, at most 12, as the iOS ServiceManager webConversations extension. */
    class WebConversations {
        private val conversations = LinkedHashMap<String, WebConversation>()
        private val lock = Mutex()

        internal fun remove(conversation: WebConversation) {
            conversations.remove(conversation.id)
        }

        suspend fun prune() {
            conversations.values.toList().forEach { if (!it.isCurrent() || it.isExpired()) it.close(if (it.isExpired()) "expired" else "pageChanged") }
        }

        suspend fun close(owner: Owner? = null, domain: String? = null) {
            conversations.values.filter { (owner == null || it.owner == owner) && (domain == null || it.service.domain == domain) }.forEach { it.close() }
        }

        /** Runs one conversation operation, opening a page for a new submission and routing later ones by reference. */
        suspend fun invoke(
            service: ServiceDefinition, args: JsonObject, owner: Owner, pages: Pages,
            attachments: List<WebsiteAttachment> = emptyList(), session: JsonObject? = null, pageURL: String? = null,
        ): JsonElement = lock.withLock {
            WebConversationContract.validateInput(args, service)
            prune()
            val isNew = args.string("operation") == "submit" && args["conversationRef"] is JsonNull
            val conversation = if (isNew) {
                open(service, owner, pages, session, pageURL)
            } else {
                val reference = args.string("conversationRef")
                val submission = args.string("submissionId")
                val found = conversations.values.firstOrNull {
                    it.owner == owner && it.service.domain == service.domain && (reference == it.id || submission?.let(it::ownsSubmission) == true)
                } ?: throw WebsiteProviderError("Website conversation reference expired or belongs to another caller")
                if ((session != null && session != found.selectedSession) || (pageURL != null && pageURL != found.initialPageURL)) {
                    throw WebsiteProviderError("Website conversation routing cannot switch accounts or targets; start a new conversation", LLMFailureKind.UnsupportedInput)
                }
                found
            }
            try {
                conversation.call(args, attachments)
            } catch (error: Throwable) {
                if (isNew) conversation.close()
                throw error
            }
        }

        private suspend fun open(service: ServiceDefinition, owner: Owner, pages: Pages, session: JsonObject?, pageURL: String?): WebConversation {
            if (conversations.size >= 12) throw WebsiteProviderError("Too many website conversations are open or opening")
            val action = service.action(WebConversationContract.ACTION_ID) ?: throw WebsiteProviderError("The website conversation service is unavailable")
            session?.let { WebSessionContract.destination(it, service.domain) }
            val destination = pageURL?.let { WebSessionContract.destination(it, service.domain) }
                ?: action.string("baseUrl") ?: service.manifest.string("baseUrl") ?: "https://${service.domain}/"
            val (pageId, frameId) = pages.open(service, destination)
            try {
                var selected = session
                if (WebSessionContract.isEnabled(service)) {
                    val discovered = pages.run(service, frameId, WebSessionContract.LIST_ACTION, JsonObject(emptyMap()))
                    WebSessionContract.validateSessions(discovered, service.domain)
                    val available = discovered as JsonArray
                    if (selected == null) selected = available.firstOrNull() as? JsonObject
                    else if (selected !in available) selected = null
                    OxLog.info("webConversation.session", "domain" to service.domain, "available" to available.size, "selected" to (selected != null))
                }
                if (action.flag("requireAuth") && selected == null) {
                    throw OxFunctionError("authentication_required", "No logged-in session was selected or discovered. No action was executed. Invoke the website's standard login action if needed, or listSessions to inspect available accounts. Never fabricate a descriptor or automatically replay writes.")
                }
                val generation = pages.generation(pageId) ?: throw WebsiteProviderError("The website conversation page did not load", LLMFailureKind.Network)
                val conversation = WebConversation(UUID.randomUUID().toString().uppercase(), owner, service, pages, pageId, frameId, generation, selected, destination)
                conversation.registry = this
                conversations[conversation.id] = conversation
                OxLog.info("webConversation.opened", "id" to conversation.id.take(8), "domain" to service.domain, "owner" to owner.toString())
                return conversation
            } catch (error: Throwable) {
                pages.close(pageId)
                throw error
            }
        }
    }
}

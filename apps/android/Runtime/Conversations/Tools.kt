package ai.openox.ox.runtime.conversations

import ai.openox.ox.diagnostics.OxLog
import ai.openox.ox.runtime.durable.AgentRuntimeException
import ai.openox.ox.runtime.files.ProfileFiles
import ai.openox.ox.runtime.modelproviders.ProviderFunctions
import ai.openox.ox.runtime.schedules.ScheduleFunctions
import ai.openox.ox.runtime.credentials.Secret
import ai.openox.ox.runtime.credentials.SecretFunctions
import ai.openox.ox.runtime.services.ServiceTools
import ai.openox.ox.runtime.skills.SkillsMount
import ai.openox.ox.runtime.services.web.WebSearch
import ai.openox.ox.runtime.services.web.publicweb.WebFetch
import ai.openox.ox.runtime.vm.ExecutionBudget
import ai.openox.ox.runtime.vm.ExecutionOutput
import ai.openox.ox.runtime.vm.ExecutionVm
import ai.openox.ox.runtime.services.repository.OxRepositories
import ai.openox.ox.runtime.vm.Actions
import ai.openox.ox.runtime.vm.OxFunctionError
import ai.openox.ox.runtime.vm.ToolCatalog
import java.util.concurrent.atomic.AtomicInteger
import kotlin.coroutines.cancellation.CancellationException
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.addJsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonArray

internal class OxTools(
    private val catalog: ToolCatalog,
    private val files: ProfileFiles,
    private val web: WebFetch,
    private val filesystem: suspend (capability: String, operation: String, arguments: JsonObject) -> JsonElement,
    private val rename: suspend (conversation: Int, title: String) -> Boolean,
    private val services: ServiceTools,
    private val user: UserFunctions,
    private val skills: SkillsMount,
    private val secrets: SecretFunctions,
    private val redactions: java.util.concurrent.ConcurrentHashMap<Int, MutableSet<String>>,
    private val search: WebSearch,
    private val conversations: suspend (conversation: Int, name: String, arguments: JsonObject) -> JsonElement,
    private val providerFunctions: ProviderFunctions,
    private val scheduleFunctions: ScheduleFunctions,
    private val requireApproval: suspend (conversation: Int, action: String, args: JsonElement, purpose: String?) -> Unit,
    private val repositories: OxRepositories,
) {
    private val vm = ExecutionVm(catalog)

    suspend fun execute(conversation: Int, arguments: JsonObject): JsonObject {
        val source = (arguments["source"] as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull
        if (source.isNullOrBlank()) return result("missing 'source'", failed = true)
        if (source.length > ToolCatalog.MAX_SOURCE_CHARS) return result("'source' exceeds ${ToolCatalog.MAX_SOURCE_CHARS} characters", failed = true)
        val started = System.nanoTime()
        val calls = AtomicInteger()
        val fetches = AtomicInteger()
        redactions.remove(conversation)
        val output = vm.run(source) { name, values, budget ->
            calls.incrementAndGet()
            call(conversation, name, values, fetches, budget)
        }
        val raw = (output.lines + listOfNotNull(output.failure?.let { "[error] $it" })).joinToString("\n").ifEmpty { "(no output)" }
        val text = redactions.remove(conversation)?.let { Secret.redact(raw, it) } ?: raw
        val shown = truncated(conversation, text)
        OxLog.info(
            "tool.execute", "conversation" to conversation, "purpose" to (arguments["purpose"] as? JsonPrimitive)?.contentOrNull?.take(80),
            "sourceChars" to source.length, "calls" to calls.get(), "failed" to (output.failure != null), "outputBytes" to text.length,
            "truncated" to (shown != text), "durationMs" to (System.nanoTime() - started) / 1_000_000,
        )
        return result(shown, failed = output.failure != null)
    }

    suspend fun evaluate(conversation: Int, source: String): ExecutionOutput {
        val fetches = AtomicInteger()
        return vm.run(source) { name, values, budget -> call(conversation, name, values, fetches, budget) }
    }

    private suspend fun call(conversation: Int, name: String, arguments: JsonObject, fetches: AtomicInteger, budget: ExecutionBudget): JsonElement {
        val action = TRACKED_AS[name] ?: name
        if (action in Actions.builtIn && action !in GATED_INSIDE) {
            val purpose = (arguments["purpose"] as? JsonPrimitive)?.contentOrNull
            val recorded = JsonObject(arguments - "purpose" - "content" - "base64" - "value")
            budget.exempt { requireApproval(conversation, action, recorded, purpose) }
        }
        return dispatch(conversation, name, arguments, fetches, budget)
    }

    private suspend fun dispatch(conversation: Int, name: String, arguments: JsonObject, fetches: AtomicInteger, budget: ExecutionBudget): JsonElement = when (name) {
        "ox.web.search" -> budget.exempt { search.search(conversation, arguments) }
        "ox.schedule.list", "ox.schedule.create", "ox.schedule.delete", "ox.schedule.enable", "ox.schedule.run", "ox.schedule.complete" ->
            budget.exempt { scheduleFunctions.call(conversation, name, arguments) }
        "ox.provider.list", "ox.provider.default", "ox.provider.get", "ox.provider.models", "ox.provider.generate", "ox.provider.validate", "ox.provider.save",
        "ox.provider.delete", "ox.provider.authenticate", "ox.provider.deauthenticate" -> budget.exempt { providerFunctions.call(conversation, name, arguments) }
        "ox.conversation.start", "ox.conversation.send", "ox.conversation.wait", "ox.conversation.search", "ox.conversation.stop", "ox.conversation.children",
        "ox.conversation.model", "ox.conversation.setModel", "ox.conversation.delete" ->
            budget.exempt { conversations(conversation, name, arguments) }
        "ox.web.fetch" -> {
            if (fetches.incrementAndGet() > ToolCatalog.MAX_FETCHES) throw OxFunctionError("limit_exceeded", "This execution already fetched ${ToolCatalog.MAX_FETCHES} resources")
            web.fetch(arguments)
        }
        "ox.user.choose", "ox.user.input", "ox.user.follow", "ox.user.progress" -> budget.exempt { user.call(conversation, name, arguments) }
        "ox.secret.list", "ox.secret.add", "ox.secret.delete" -> budget.exempt { secrets.call(conversation, name, arguments) }
        "ox.repository.list", "ox.repository.conflicts", "ox.repository.resolve", "ox.repository.connect", "ox.repository.sync", "ox.repository.enable",
        "ox.repository.disconnect", "ox.repository.export" -> budget.exempt { repositories.call(conversation, name, arguments) }
        "ox.conversation.rename" -> {
            val title = (arguments["title"] as? JsonPrimitive)?.contentOrNull?.trim().orEmpty()
            if (title.isEmpty() || title.length > MAX_TITLE) throw OxFunctionError("invalid_arguments", "Provide a title of at most $MAX_TITLE characters")
            buildJsonObject {
                put("renamed", rename(conversation, title))
                put("title", title)
            }
        }
        else -> {
            val operation = FILE_OPERATIONS[name]
                ?: return budget.exempt { services.call(conversation, name, arguments, budget) } ?: throw OxFunctionError("unavailable", "$name is not available on this device yet")
            val path = (arguments["path"] as? JsonPrimitive)?.contentOrNull.orEmpty()
            if (operation == "write") (arguments["content"] as? JsonPrimitive)?.contentOrNull?.let { skills.requireValid(path, it) }
            if (operation == "copy") {
                val from = (arguments["from"] as? JsonPrimitive)?.contentOrNull.orEmpty()
                val to = (arguments["to"] as? JsonPrimitive)?.contentOrNull.orEmpty()
                skills.copy(from, to)?.let { return it }
            }
            val previous = if (operation == "edit") skills.previousText(path) else null
            val capability = files.grant(conversation, operation)
            try {
                filesystem(capability, operation, arguments).also { if (operation == "edit") skills.requireValidEdit(path, previous) }
            } catch (error: AgentRuntimeException) {
                val reported = runCatching { Json.parseToJsonElement(error.message.orEmpty()) }.getOrNull() as? JsonObject ?: throw error
                throw OxFunctionError(
                    (reported["code"] as? JsonPrimitive)?.contentOrNull ?: "failed",
                    listOfNotNull((reported["message"] as? JsonPrimitive)?.contentOrNull, (reported["recovery"] as? JsonPrimitive)?.contentOrNull).joinToString(" "),
                )
            } finally {
                files.revoke(capability)
            }
        }
    }

    private fun result(text: String, failed: Boolean) = buildJsonObject {
        putJsonArray("content") {
            addJsonObject {
                put("type", "text")
                put("text", text)
            }
        }
        put("isError", failed)
    }

    private suspend fun truncated(conversation: Int, text: String): String {
        val budget = ToolCatalog.MAX_OUTPUT_TOKENS * ToolCatalog.CHARACTERS_PER_TOKEN
        if (text.length <= budget) return text
        val headEnd = (budget / 2).let { if (text[it - 1].isHighSurrogate()) it - 1 else it }
        val tailStart = (text.length - (budget - budget / 2)).let { if (text[it].isLowSurrogate()) it + 1 else it }
        val saved = runCatching { files.keep(conversation, text) }.onFailure { if (it is CancellationException) throw it }
        saved.exceptionOrNull()?.let { OxLog.error("tool.output.save.failed", "conversation" to conversation, "outputChars" to text.length, "error" to it.message) }
        return catalog.truncation(
            head = text.substring(0, headEnd), tail = text.substring(tailStart),
            originalTokens = tokens(text.length), totalLines = text.count { it == '\n' } + 1, truncatedTokens = tokens(tailStart - headEnd), saved = saved,
        )
    }

    private fun tokens(characters: Int) = (characters + ToolCatalog.CHARACTERS_PER_TOKEN - 1) / ToolCatalog.CHARACTERS_PER_TOKEN

    private companion object {
        /** Functions that apply their Action policy themselves, with a specific prompt. */
        val GATED_INSIDE = setOf(
            Actions.conversationDelete, Actions.providerDeauthenticate,
            Actions.scheduleCreate, Actions.scheduleDelete, Actions.scheduleEnable, Actions.scheduleRun,
        )
        /** Functions iOS tracks under a different Action name; ls and find keep their iOS list and glob names. */
        val TRACKED_AS = mapOf(
            "ox.conversation.model" to Actions.appModel, "ox.conversation.setModel" to Actions.appSetModel,
            "ox.conversation.rename" to Actions.appRenameConversation, "ox.fs.ls" to Actions.fsList, "ox.fs.find" to Actions.fsGlob,
        )
        const val MAX_TITLE = 50
        val FILE_OPERATIONS = mapOf(
            "ox.fs.stat" to "stat", "ox.fs.ls" to "list", "ox.fs.read" to "read", "ox.fs.write" to "write", "ox.fs.edit" to "edit",
            "ox.fs.mkdir" to "mkdir", "ox.fs.rm" to "rm", "ox.fs.move" to "move", "ox.fs.copy" to "copy", "ox.fs.find" to "glob", "ox.fs.grep" to "grep",
        )
    }
}

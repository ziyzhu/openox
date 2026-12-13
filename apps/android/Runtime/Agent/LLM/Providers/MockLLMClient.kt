package ai.openox.ox.runtime.agent.llm.providers

import ai.openox.ox.diagnostics.OxLog
import ai.openox.ox.runtime.vm.ToolCatalog
import kotlinx.coroutines.delay
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonObject

/**
 * The on-device Mock model, as iOS MockLLMClient: numbered scenarios from the catalog, `<intent>execute` /
 * `reply` / `section` directives, and Android's `js <script>` shortcut, replayed as pi-ai stream events.
 */
object MockModel {
    const val ID = "mock"
    const val NAME = "Mock"
    const val TEXT_ONLY_ID = "mock-text-only"
    const val TEXT_ONLY_NAME = "Mock Text Only"

    fun displayName(modelId: String) = if (modelId == TEXT_ONLY_ID) TEXT_ONLY_NAME else NAME

    data class Clock(
        val firstTokenMs: Long = 150,
        val betweenDeltasMs: Long = 20,
        val beforeToolCallMs: Long = 80,
        val beforeDoneMs: Long = 40,
        val streamCharacters: Boolean = false,
        val wordsPerDelta: Int = 1,
    )

    suspend fun stream(conversationId: Int, messages: List<JsonObject>, emit: (JsonElement) -> Unit, systemPrompt: String = "") {
        val (scenario, turn) = if ("context summarization assistant" in systemPrompt) Scenario.compactionSummary to 0 else plan(messages)
        val context = TurnContext(turn, systemPrompt, messages, recentToolResults(messages))
        val steps = scenario.respond(context)
        OxLog.info("mockLLMClient.scenario", "conversation" to conversationId, "scenario" to scenario.name, "turn" to turn, "steps" to steps.size, "results" to context.toolResults.size)
        Replayer(conversationId, steps, scenario.clock ?: Clock()).run(emit)
    }

    private fun plan(messages: List<JsonObject>): Pair<Scenario, Int> {
        var turn = 0
        for (message in messages.asReversed()) {
            when (message.string("role")) {
                "assistant" -> turn += 1
                "user" -> {
                    val text = firstText(message)
                    if (text.startsWith(SCRIPT_PREFIX)) return scriptScenario(text.removePrefix(SCRIPT_PREFIX).substringBefore("\n\n")) to turn
                    val intent = intent(text)
                    if (intent.startsWith("execute\n")) return scriptScenario(intent.removePrefix("execute\n")) to turn
                    if (intent.startsWith("reply\n")) return Scenario("reply", listOf(Step.Say(intent.removePrefix("reply\n")), Step.Stop("stop"))) to turn
                    if (intent.startsWith("section\n")) {
                        val key = intent.removePrefix("section\n")
                        return Scenario("section") { listOf(Step.Say(it.section(key) ?: "(mock) No $key section."), Step.Stop("stop")) } to turn
                    }
                    Scenario.defaultLibrary[intent.lowercase()]?.let { return it to turn }
                    if (intent.startsWith("[system]")) continue
                    return Scenario.echo to turn
                }
            }
        }
        return Scenario.echo to 0
    }

    /** Runs one script, then echoes its output in a fenced block, as Android's `js` shortcut always has. */
    private fun scriptScenario(source: String) = Scenario("execute") { context ->
        if (context.turn == 0) listOf(Scenario.execute(source))
        else listOf(Step.Say(scriptReply(context.toolResults.lastOrNull()?.let(::resultText).orEmpty())), Step.Stop("stop"))
    }

    private fun scriptReply(output: String): String =
        if (output.isBlank()) "(mock) The script returned no output." else "(mock) The script returned:\n\n```\n$output\n```"

    private fun recentToolResults(messages: List<JsonObject>): List<JsonObject> {
        val out = mutableListOf<JsonObject>()
        for (message in messages.asReversed()) {
            when (message.string("role")) {
                "toolResult" -> out += message
                "system" -> continue
                else -> return out.asReversed()
            }
        }
        return out.asReversed()
    }

    private fun firstText(message: JsonObject): String = when (val content = message["content"]) {
        is JsonPrimitive -> content.contentOrNull.orEmpty()
        is JsonArray -> content.firstNotNullOfOrNull { (it as? JsonObject)?.takeIf { block -> block.string("type") == "text" }?.string("text") }.orEmpty()
        else -> ""
    }

    private fun intent(text: String): String {
        val open = text.indexOf("<intent")
        val gt = if (open >= 0) text.indexOf('>', open) else -1
        val close = if (gt >= 0) text.indexOf("</intent>", gt) else -1
        return if (close < 0) text.trim() else text.substring(gt + 1, close).trim()
    }

    internal fun resultText(result: JsonObject): String =
        scriptOutput((result["content"] as? JsonArray).orEmpty().firstNotNullOfOrNull { (it as? JsonObject)?.takeIf { block -> block.string("type") == "text" }?.string("text") }.orEmpty())

    private fun scriptOutput(text: String): String {
        val body = text.indexOf("\nOutput:\n")
        if (!text.startsWith("Script ") || body < 0) return text
        return text.substring(body + "\nOutput:\n".length).replace("<console_output>\n", "").replace("\n</console_output>", "")
    }

    internal fun JsonObject.string(key: String): String? = (this[key] as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull

    private const val SCRIPT_PREFIX = "js "
}

/** What a scenario sees of the conversation, as iOS TurnContext. */
class TurnContext(val turn: Int, val systemPrompt: String, val messages: List<JsonObject>, val toolResults: List<JsonObject>) {
    private fun JsonObject.string(key: String) = (this[key] as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull

    private fun texts(message: JsonObject): List<String> = when (val content = message["content"]) {
        is JsonPrimitive -> listOfNotNull(content.contentOrNull)
        is JsonArray -> content.mapNotNull { (it as? JsonObject)?.takeIf { block -> block.string("type") == "text" }?.string("text") }
        else -> emptyList()
    } + listOfNotNull(message.string("text"))

    val hasSystemUpdates: Boolean get() = messages.any { it.string("role") == "system" }

    fun section(key: String): String? {
        val updates = messages.filter { it.string("role") == "system" }.flatMap(::texts)
        for (text in (listOf(systemPrompt) + updates).asReversed()) {
            val open = text.lastIndexOf("<$key>\n")
            if (open < 0) continue
            val close = text.indexOf("\n</$key>", open)
            if (close < 0) continue
            return text.substring(open + key.length + 3, close)
        }
        return null
    }

    val serializedUserText: String get() = messages.lastOrNull { it.string("role") == "user" }?.let(::texts)?.joinToString("\n\n").orEmpty()

    fun resultText(toolName: String? = null): String? = resultsText(toolName).lastOrNull()

    fun resultsText(toolName: String? = null): List<String> =
        toolResults.filter { toolName == null || it.string("toolName") == toolName }.map(MockModel::resultText)

    fun latestUserSaid(needle: String): Boolean = messages.lastOrNull { it.string("role") == "user" }?.let { said(it, needle) } ?: false

    fun userSaid(needle: String): Boolean = messages.any { it.string("role") == "user" && said(it, needle) }

    private fun said(message: JsonObject, needle: String) = texts(message).any { it.contains(needle, ignoreCase = true) }

    fun lastResultFailed(toolName: String? = null): Boolean? =
        toolResults.lastOrNull { toolName == null || it.string("toolName") == toolName }?.let { (it["isError"] as? JsonPrimitive)?.booleanOrNull == true }
}

sealed interface Step {
    data class Think(val text: String) : Step
    data class Say(val text: String) : Step
    data class Tool(val name: String, val args: JsonObject) : Step
    data class Wait(val ms: Long) : Step
    data class Usage(val input: Int, val output: Int) : Step
    data class Fail(val message: String, val reason: String) : Step
    data class Stop(val reason: String) : Step
}

/** A scripted reply, as iOS Scenario. */
class Scenario(val name: String, val clock: MockModel.Clock? = null, val respond: (TurnContext) -> List<Step>) {
    constructor(name: String, steps: List<Step>) : this(name, null, { steps })

    fun pacing(betweenDeltasMs: Long) = Scenario(name, (clock ?: MockModel.Clock()).copy(betweenDeltasMs = betweenDeltasMs), respond)

    fun bursts(words: Int) = Scenario(name, (clock ?: MockModel.Clock()).copy(wordsPerDelta = words), respond)

    fun characterStreaming() = Scenario(name, (clock ?: MockModel.Clock()).copy(streamCharacters = true), respond)

    class Entry(val number: String, val label: String, val scenario: Scenario)

    companion object {
        val catalog: List<Pair<String, List<Entry>>> by lazy {
            listOf(
                "Core & edges" to listOf(
                    Entry("0", "empty — instant stop, no content", empty),
                    Entry("1", "long — one very long message", longOutput),
                    Entry("2", "slow — 3s before the first token", slowFirstToken),
                    Entry("3", "truncated — stops at the token ceiling", truncated),
                    Entry("4", "error — fails mid-stream", errorMidstream),
                ),
                "Text & streaming" to listOf(
                    Entry("10", "markdown — full markdown", markdown),
                    Entry("11", "cjk — CJK + emoji + tables", cjk),
                    Entry("12", "thinking — reason, then answer", thinkingOnly),
                    Entry("13", "thinkslow — live thinking row (~8s)", slowThinking),
                    Entry("14", "interleave — alternating think/say", interleaved),
                    Entry("17", "faststream — CI-speed fade demo", fastStream),
                    Entry("18", "selectcode — selectable code while streaming", selectableCodeStream),
                    Entry("19", "background — stream after the reader scrolls away", backgroundStream),
                    Entry("21", "focusstream — stream while the composer is focused", focusedStream),
                    Entry("96", "burststream — 8-word deltas every 150 ms", burstStream),
                    Entry("97", "characterstream — partial words near a line break", characterStream),
                    Entry("98", "longprose — ~120 KB of headings, paragraphs, and lists", longProse),
                    Entry("99", "longmixed — longprose with a code block every 10 sections", longMixed),
                ),
                "Tool loops & interaction" to listOf(
                    Entry("22", "parallel — two reads, synthesize", parallelTools),
                    Entry("23", "model selection — stage a switch (23 error fails)", modelSelectionChange),
                    Entry("24", "choice — yes/no gate (branches)", binaryChoiceFlow),
                    Entry("25", "choice — pick-one gate (branches)", choiceFlow),
                    Entry("26", "virtual machine cancel — stop pending JavaScript", virtualMachineCancellation),
                    Entry("27", "truncated tool — reject incomplete arguments", truncatedToolCall),
                    Entry("28", "pending stop — reject missing terminal reason", pendingStopReason),
                    Entry("29", "compaction — estimate, isolate, and summarize", compaction),
                ),
                "Files & handoffs" to listOf(
                    Entry("30", "chart — inline JavaScript", htmlChart),
                    Entry("31", "diagrams — Mermaid block and SVG file", diagrams),
                    Entry("50", "login — auth card → resume after login", login),
                    Entry("53", "recover — tool error, then fall back", recover),
                    Entry("58", "files — write, edit, rename, and display", fileWorkflow),
                    Entry("69", "showPage — human verification", botControl),
                    Entry("74", "progress — report, continue thinking, then answer", progressReport),
                    Entry("75", "embeds — file and remote image", embeds),
                    Entry("76", "video — embed inline file video", video),
                    Entry("77", "payment — user-controlled checkout", payment),
                ),
                "Context & diagnostics" to listOf(
                    Entry("66", "final context — defer compaction until another request", deferredCompaction),
                    Entry("67", "overflow recovery — compact and retry once", overflowRecovery),
                    Entry("68", "overflow failure — stop after one retry", overflowFailure),
                    Entry("71", "rate limit — normalize provider quota errors", rateLimited),
                    Entry("72", "prompt context — unified skills and current service and file state", skillCatalog),
                    Entry("73", "memory — freeze prompt context and read updates on demand", memoryOnDemand),
                    Entry("80", "app information — read app identity and current model", appInformation),
                    Entry("90", "app logs — approve or deny diagnostic access", appLogs),
                ),
            )
        }

        val defaultLibrary: Map<String, Scenario> by lazy {
            catalog.flatMap { it.second }.associate { it.number to it.scenario } + mapOf(
                "23 defaults" to defaultModelSelection,
                "23 error" to modelSelectionChange,
                "72 bundled" to skillCatalog,
                "72 attached" to skillCatalog,
                List(200) { "slow" }.joinToString(" ") to slowFirstToken,
            )
        }

        private val menuText: String by lazy {
            (listOf("(mock) Type a number to run a scenario:\n") + catalog.flatMap { (group, entries) ->
                listOf("**$group**") + entries.map { "- `${it.number}` ${it.label}" } + ""
            }).joinToString("\n")
        }

        val echo: Scenario get() = Scenario("echo", listOf(Step.Say(menuText), Step.Stop("stop")))

        fun execute(source: String) = Step.Tool(ToolCatalog.EXECUTE, buildJsonObject {
            put("purpose", "Run Mock scenario")
            put("source", source)
        })
    }
}

/** Streams scenario steps as pi-ai assistant events, as iOS Replayer. */
private class Replayer(private val conversationId: Int, private val steps: List<Step>, private val clock: MockModel.Clock) {
    private val content = mutableListOf<JsonObject>()
    private var usage: Pair<Int, Int>? = null

    suspend fun run(emit: (JsonElement) -> Unit) {
        emit(buildJsonObject {
            put("type", "start")
            put("partial", message("stop"))
        })
        delay(clock.firstTokenMs)
        var calls = 0
        var stop = "pending"
        for (step in steps) {
            when (step) {
                is Step.Think -> stream(step.text, thinking = true, emit)
                is Step.Say -> stream(step.text, thinking = false, emit)
                is Step.Tool -> {
                    delay(clock.beforeToolCallMs)
                    calls += 1
                    val call = buildJsonObject {
                        put("type", "toolCall")
                        put("id", "mock-$calls-${System.nanoTime() % 100_000}")
                        put("name", step.name)
                        put("arguments", step.args)
                    }
                    content += call
                    emit(buildJsonObject {
                        put("type", "toolcall_end")
                        put("contentIndex", content.lastIndex)
                        put("toolCall", call)
                        put("partial", message("toolUse"))
                    })
                    stop = "toolUse"
                }
                is Step.Wait -> delay(step.ms)
                is Step.Usage -> usage = step.input to step.output
                is Step.Stop -> stop = step.reason
                is Step.Fail -> {
                    emit(buildJsonObject {
                        put("type", "error")
                        put("reason", step.reason)
                        put("error", JsonObject(message(step.reason) + mapOf("errorMessage" to JsonPrimitive(step.message))))
                    })
                    return
                }
            }
        }
        delay(clock.beforeDoneMs)
        if (stop == "pending") {
            emit(buildJsonObject {
                put("type", "error")
                put("reason", "error")
                put("error", JsonObject(message("error") + mapOf("errorMessage" to JsonPrimitive("mock scenario ended without a stop reason"))))
            })
            return
        }
        emit(buildJsonObject {
            put("type", "done")
            put("reason", stop)
            put("message", message(stop))
        })
    }

    private suspend fun stream(text: String, thinking: Boolean, emit: (JsonElement) -> Unit) {
        val field = if (thinking) "thinking" else "text"
        val index = content.size
        content += buildJsonObject {
            put("type", field)
            put(field, "")
        }
        var accumulated = ""
        for (chunk in chunks(text)) {
            accumulated += chunk
            content[index] = buildJsonObject {
                put("type", field)
                put(field, accumulated)
            }
            emit(buildJsonObject {
                put("type", if (thinking) "thinking_delta" else "text_delta")
                put("contentIndex", index)
                put("delta", chunk)
                put("partial", message("stop"))
            })
            if (clock.betweenDeltasMs > 0) delay(clock.betweenDeltasMs)
        }
        emit(buildJsonObject {
            put("type", if (thinking) "thinking_end" else "text_end")
            put("contentIndex", index)
            put("content", "")
            put("partial", message("stop"))
        })
    }

    private fun chunks(text: String): List<String> {
        if (clock.streamCharacters) return text.map(Char::toString)
        val out = mutableListOf<String>()
        val buffer = StringBuilder()
        var words = 0
        for (character in text) {
            buffer.append(character)
            if (character.isWhitespace() && ++words >= clock.wordsPerDelta) {
                out += buffer.toString()
                buffer.clear()
                words = 0
            }
        }
        if (buffer.isNotEmpty()) out += buffer.toString()
        return out
    }

    private fun message(stopReason: String) = buildJsonObject {
        put("role", "assistant")
        put("content", JsonArray(content.toList()))
        put("api", "ox-native")
        put("provider", "ox-native:$conversationId")
        put("model", MockModel.ID)
        val (input, output) = usage ?: (0 to content.sumOf { block ->
            ((block["text"] ?: block["thinking"]) as? JsonPrimitive)?.contentOrNull?.split(Regex("\\s+"))?.count { it.isNotEmpty() } ?: 0
        })
        putJsonObject("usage") {
            put("input", input)
            put("output", output)
            put("cacheRead", 0)
            put("cacheWrite", 0)
            put("totalTokens", input + output)
            putJsonObject("cost") { listOf("input", "output", "cacheRead", "cacheWrite", "total").forEach { put(it, 0) } }
        }
        put("stopReason", stopReason)
        put("timestamp", System.currentTimeMillis())
    }
}

internal fun jsonLiteral(text: String): String = Json.encodeToString(JsonPrimitive.serializer(), JsonPrimitive(text))

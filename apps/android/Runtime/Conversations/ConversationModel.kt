package ai.openox.ox.runtime.conversations

import ai.openox.ox.runtime.agent.AssistantMessage
import ai.openox.ox.runtime.agent.ContentBlock
import ai.openox.ox.runtime.agent.ToolCall
import ai.openox.ox.runtime.agent.ToolResultMessage
import ai.openox.ox.runtime.files.FileItem
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull

object ConversationFormat {
    const val CURRENT_SCHEMA_VERSION = 1

    /** Merges adjacent agent turns, as iOS ConversationFormat.normalize. */
    fun normalize(turns: List<Turn>): List<Turn> {
        val normalized = mutableListOf<Turn>()
        for (turn in turns) {
            val existing = normalized.lastOrNull()
            if (turn is Turn.Agent && existing is Turn.Agent) {
                normalized[normalized.lastIndex] = Turn.Agent(
                    AgentTurn(existing.turn.at, existing.turn.generations + turn.turn.generations, existing.turn.steps + turn.turn.steps, turn.turn.outcome),
                    existing.id,
                )
            } else {
                normalized += turn
            }
        }
        return normalized
    }
}

/** One user or agent turn, as iOS Turn. Times are seconds since 1970. */
sealed interface Turn {
    val id: TurnID
    val at: Double

    data class User(val turn: UserTurn, override val id: TurnID = TurnID()) : Turn {
        override val at: Double get() = turn.at
    }

    data class Agent(val turn: AgentTurn, override val id: TurnID = TurnID()) : Turn {
        override val at: Double get() = turn.at
    }

    /** Replaces every file reference, as iOS mappingFiles. */
    fun mappingFiles(replace: (FileItem) -> FileItem): Turn {
        fun content(blocks: List<ContentBlock>) = blocks.map { if (it is ContentBlock.Attachment) ContentBlock.Attachment(replace(it.file)) else it }
        return when (this) {
            is User -> copy(turn = turn.copy(attachments = turn.attachments.map(replace)))
            is Agent -> copy(turn = turn.copy(
                steps = turn.steps.map { step ->
                    val kind = (step.kind as? Step.Kind.Execute)?.let { execute ->
                        Step.Kind.Execute(execute.execution.copy(effects = execute.execution.effects.map { it.mappingFiles(replace) }))
                    } ?: step.kind
                    step.copy(kind = kind, toolResult = step.toolResult?.let { it.copy(content = content(it.content)) })
                },
                generations = turn.generations.map { generation ->
                    generation.copy(assistantMessage = generation.assistantMessage?.let { it.copy(content = content(it.content)) })
                },
            ))
        }
    }
}

data class UserTurn(
    val intent: String,
    val attachments: List<FileItem>,
    val at: Double,
    val submissionID: SubmissionID? = null,
    val skillInvocation: UserSkillInvocation? = null,
    val scheduleName: String? = null,
)

/** A skill run by the user; [skill] keeps the iOS Skill JSON (name, description, instructions, …). */
data class UserSkillInvocation(val skill: JsonObject, val argument: String) {
    val name: String get() = (skill["name"] as? JsonPrimitive)?.contentOrNull.orEmpty()
    val instructions: String get() = (skill["instructions"] as? JsonPrimitive)?.contentOrNull.orEmpty()

    val expandedIntent: String get() = if (argument.isEmpty()) instructions else "$instructions\n\n$argument"

    val displayTitle: String get() = argument.ifEmpty { "/$name" }
}

data class AgentTurn(val at: Double, val generations: List<ModelGeneration>, val steps: List<Step>, val outcome: TurnOutcome)

data class ModelGeneration(
    val id: AgentGenerationID,
    val at: Double,
    val model: String,
    val outcome: TurnOutcome,
    val assistantMessage: AssistantMessage? = null,
) {
    val completedAt: Double? get() = outcome.completedAt
}

sealed interface TurnOutcome {
    data object Running : TurnOutcome
    data class Completed(val at: Double) : TurnOutcome
    data class Failed(val at: Double, val message: String) : TurnOutcome
    data class Cancelled(val at: Double) : TurnOutcome

    val completedAt: Double? get() = when (this) {
        Running -> null
        is Completed -> at
        is Failed -> at
        is Cancelled -> at
    }

    val error: String? get() = when (this) {
        Running, is Completed -> null
        is Failed -> message
        is Cancelled -> "aborted"
    }
}

/** The most recent context compaction, as iOS latestContextCompaction. */
val List<Turn>.latestContextCompaction: ContextCompaction?
    get() = asReversed().asSequence().filterIsInstance<Turn.Agent>()
        .flatMap { it.turn.steps.asReversed().asSequence() }
        .firstNotNullOfOrNull { (it.kind as? Step.Kind.Compaction)?.value }

data class Step(
    val id: StepID = StepID(),
    val generation: AgentGenerationID,
    val kind: Kind,
    val toolCall: ToolCall? = null,
    val toolResult: ToolResultMessage? = null,
) {
    sealed interface Kind {
        data class Reasoning(val text: String) : Kind
        data class Text(val text: String) : Kind
        data class Execute(val execution: Execution) : Kind
        data class Confirm(val prompt: AgentPrompt) : Kind
        data class Choice(val prompt: AgentPrompt) : Kind
        data class Compaction(val value: ContextCompaction) : Kind
        data object Wire : Kind
    }
}

data class ContextCompaction(val at: Double, val tokensBefore: Int)

data class Execution(
    val source: String,
    val effects: List<ExecutionEffect>,
    val outcome: ExecutionOutcome,
    val invocationTrace: InvocationTrace? = null,
) {
    val output: String get() = when (outcome) {
        ExecutionOutcome.Running -> ""
        is ExecutionOutcome.Succeeded -> outcome.output
        is ExecutionOutcome.Failed -> outcome.output
    }

    val isError: Boolean get() = outcome is ExecutionOutcome.Failed
}

sealed interface ExecutionOutcome {
    data object Running : ExecutionOutcome
    data class Succeeded(val output: String) : ExecutionOutcome
    data class Failed(val output: String) : ExecutionOutcome
}

/**
 * What an execution embedded in the transcript, as iOS ExecutionEffect. Service controls, inspectors, cards, videos
 * and images keep their iOS JSON, since Android renders them by type only.
 */
sealed interface ExecutionEffect {
    data class Invocation(val invocation: ai.openox.ox.runtime.conversations.Invocation) : ExecutionEffect
    data class Progress(val message: String) : ExecutionEffect
    data class ServiceControl(val value: JsonObject) : ExecutionEffect
    data class ServiceInspector(val value: JsonObject) : ExecutionEffect
    data class Shoveler(val value: JsonObject) : ExecutionEffect
    data class Video(val value: JsonObject) : ExecutionEffect
    data class Image(val value: JsonObject) : ExecutionEffect
    data class Artifact(val file: FileItem) : ExecutionEffect
    data class Skill(val skill: JsonObject) : ExecutionEffect
    data class Media(val file: FileItem) : ExecutionEffect

    fun mappingFiles(replace: (FileItem) -> FileItem): ExecutionEffect = when (this) {
        is Artifact -> Artifact(replace(file))
        is Media -> Media(replace(file))
        else -> this
    }
}

data class AgentPrompt(val prompt: String, val options: List<String>, val outcome: PromptOutcome, val permission: JsonObject? = null) {
    val answer: String? get() = when (outcome) {
        PromptOutcome.Pending -> null
        is PromptOutcome.Answered -> outcome.answer
        is PromptOutcome.Cancelled -> outcome.answer
    }

    val resolution: String? get() = when (outcome) {
        PromptOutcome.Pending -> null
        is PromptOutcome.Answered -> outcome.resolution
        is PromptOutcome.Cancelled -> outcome.resolution
    }
}

sealed interface PromptOutcome {
    data object Pending : PromptOutcome
    data class Answered(val answer: String, val resolution: String?) : PromptOutcome
    data class Cancelled(val answer: String, val resolution: String?) : PromptOutcome
}

/** Conversation metadata, as iOS ConversationMeta. Dates are seconds since 1970. */
data class ConversationMeta(
    val id: String,
    val createdAt: Double,
    val lastActivity: Double? = null,
    val title: String? = null,
    val isFavorite: Boolean = false,
    val attachedServiceDomains: List<String> = emptyList(),
    val preview: String? = null,
    val hasUnreadResponse: Boolean = false,
    val scheduleID: String? = null,
    val parentID: String? = null,
    val childIDs: List<String> = emptyList(),
    val lastUserMessageAt: Double? = null,
    val turnEnding: TurnEnding? = null,
    val schemaVersion: Int = ConversationFormat.CURRENT_SCHEMA_VERSION,
) {
    enum class TurnEnding(val raw: String) { Stopped("stopped"), Failed("failed") }

    val displayTitle: String get() = title?.takeIf { it.isNotEmpty() } ?: preview?.takeIf { it.isNotEmpty() } ?: "New conversation"

    val activityDate: Double get() = lastUserMessageAt ?: lastActivity ?: createdAt
}

internal fun JsonElement?.string(): String? = (this as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull

/**
 * Decodes Swift Codable turns stored in ox.native.turn and ox.native.presentation entries, as the iOS Codable
 * extensions in ConversationModel. Dates are seconds since 2001; files are stored names.
 */
object ConversationCodec {
    private fun JsonObject.obj(key: String) = this[key] as? JsonObject
    private fun JsonObject.array(key: String) = (this[key] as? kotlinx.serialization.json.JsonArray).orEmpty()
    private fun JsonObject.date(key: String): Double = ConversationDates.decode((this[key] as? JsonPrimitive)?.content?.toDoubleOrNull() ?: 0.0)
    private fun JsonObject.millis(key: String): Long = (date(key) * 1000).toLong()
    private fun JsonObject.flag(key: String) = (this[key] as? JsonPrimitive)?.content == "true"
    private fun JsonObject.number(key: String) = (this[key] as? JsonPrimitive)?.content?.toIntOrNull()
    private fun JsonObject.required(key: String): String = this[key].string() ?: throw IllegalArgumentException("Missing $key")

    fun turn(value: JsonObject): Turn {
        val id = TurnID(value.required("id"))
        return when (value.required("type")) {
            "user" -> {
                val user = value.obj("user") ?: throw IllegalArgumentException("Missing user")
                Turn.User(UserTurn(
                    intent = user.required("intent"),
                    attachments = user.array("attachments").mapNotNull { it.string()?.let(::FileItem) },
                    at = user.date("at"),
                    submissionID = user["submissionID"].string()?.let(::SubmissionID),
                    skillInvocation = user.obj("skillInvocation")?.let { UserSkillInvocation(it.obj("skill") ?: JsonObject(emptyMap()), it["argument"].string().orEmpty()) },
                    scheduleName = user["scheduleName"].string(),
                ), id)
            }
            "agent" -> {
                val agent = value.obj("agent") ?: throw IllegalArgumentException("Missing agent")
                Turn.Agent(AgentTurn(
                    agent.date("at"),
                    agent.array("generations").map { generation(it as JsonObject) },
                    agent.array("steps").map { step(it as JsonObject) },
                    outcome(agent.obj("outcome")),
                ), id)
            }
            else -> throw IllegalArgumentException("Unknown conversation turn type")
        }
    }

    private fun generation(value: JsonObject) = ModelGeneration(
        AgentGenerationID(value.required("id")), value.date("at"), value.required("model"), outcome(value.obj("outcome")),
        value.obj("assistantMessage")?.let(::assistant),
    )

    fun outcome(value: JsonObject?): TurnOutcome = when (value?.get("type").string()) {
        "completed" -> TurnOutcome.Completed(value!!.date("at"))
        "failed" -> TurnOutcome.Failed(value!!.date("at"), value["message"].string().orEmpty())
        "cancelled" -> TurnOutcome.Cancelled(value!!.date("at"))
        else -> TurnOutcome.Running
    }

    private fun assistant(value: JsonObject): AssistantMessage {
        val usage = value.obj("usage")
        return AssistantMessage(
            model = value["model"].string().orEmpty(),
            content = value.array("content").mapNotNull { content(it as? JsonObject) },
            usage = ai.openox.ox.runtime.agent.Usage(
                usage?.number("input") ?: 0, usage?.number("output") ?: 0, usage?.number("cachedInput") ?: 0,
                usage?.number("cacheWriteInput"), usage?.number("totalTokens") ?: 0,
            ),
            stopReason = ai.openox.ox.runtime.agent.StopReason.entries.firstOrNull { it.raw == value["stopReason"].string() } ?: ai.openox.ox.runtime.agent.StopReason.Pending,
            errorMessage = value["errorMessage"].string(),
            failureKind = value["failureKind"].string(),
            responseID = value["responseID"].string(),
            rawStopReason = value["rawStopReason"].string(),
            timestamp = value.millis("timestamp"),
        )
    }

    private fun content(value: JsonObject?): ContentBlock? = when (value?.get("type").string()) {
        "text" -> value!!.obj("text")?.let { ContentBlock.Text(ai.openox.ox.runtime.agent.TextContent(it["text"].string().orEmpty(), it["textSignature"].string(), it["thoughtSignature"].string())) }
        "thinking" -> value!!["thinking"].let { thinking ->
            (thinking as? JsonObject)?.let { ContentBlock.Thinking(ai.openox.ox.runtime.agent.ThinkingContent(it["thinking"].string().orEmpty(), it["thinkingSignature"].string(), it["thoughtSignature"].string())) }
                ?: ContentBlock.Thinking(ai.openox.ox.runtime.agent.ThinkingContent(thinking.string().orEmpty()))
        }
        "toolCall" -> value!!.obj("toolCall")?.let { ContentBlock.Call(call(it)) }
        "attachment" -> value!!["attachment"].string()?.let { ContentBlock.Attachment(FileItem(it)) }
        else -> null
    }

    private fun call(value: JsonObject) = ToolCall(
        value["id"].string().orEmpty(), value["name"].string().orEmpty(), value["arguments"] ?: JsonObject(emptyMap()),
        value["thoughtSignature"].string(), value["providerItemID"].string(), value["providerCallID"].string(),
    )

    private fun result(value: JsonObject) = ToolResultMessage(
        toolCallId = value["toolCallId"].string().orEmpty(),
        toolName = value["toolName"].string().orEmpty(),
        content = value.array("content").mapNotNull { content(it as? JsonObject) },
        isError = value.flag("isError"),
        timestamp = value.millis("timestamp"),
        providerCallID = value["providerCallID"].string(),
        structuredContent = value.obj("diagnostics")?.get("structuredContent"),
        activatedSkills = value.array("activatedSkills").mapNotNull { skill ->
            (skill as? JsonObject)?.let { ai.openox.ox.runtime.agent.ActivatedSkillContext(it["name"].string().orEmpty(), it["path"].string().orEmpty(), it["content"].string().orEmpty()) }
        },
    )

    fun step(value: JsonObject): Step {
        val kind = when (value.required("type")) {
            "reasoning" -> Step.Kind.Reasoning(value["reasoning"].string().orEmpty())
            "text" -> Step.Kind.Text(value["text"].string().orEmpty())
            "contextCompaction" -> Step.Kind.Compaction(compaction(value.obj("contextCompaction")))
            "wire" -> Step.Kind.Wire
            "action" -> {
                val action = value.obj("action") ?: throw IllegalArgumentException("Missing action")
                when (action.required("type")) {
                    "execute" -> Step.Kind.Execute(execution(action.obj("execute") ?: JsonObject(emptyMap())))
                    "confirm" -> Step.Kind.Confirm(prompt(action.obj("confirm")))
                    "choice" -> Step.Kind.Choice(prompt(action.obj("choice")))
                    else -> throw IllegalArgumentException("Unknown step action type")
                }
            }
            else -> throw IllegalArgumentException("Unknown step type")
        }
        return Step(StepID(value.required("id")), AgentGenerationID(value.required("generation")), kind,
            value.obj("toolCall")?.let(::call), value.obj("toolResult")?.let(::result))
    }

    private fun compaction(value: JsonObject?) = ContextCompaction(value?.date("at") ?: 0.0, value?.number("tokensBefore") ?: 0)

    private fun execution(value: JsonObject): Execution {
        val outcome = value.obj("outcome")
        val trace = value.obj("invocationTrace")
        return Execution(
            value["source"].string().orEmpty(),
            value.array("effects").mapNotNull { effect(it as? JsonObject) },
            when (outcome?.get("type").string()) {
                "succeeded" -> ExecutionOutcome.Succeeded(outcome!!["output"].string().orEmpty())
                "failed" -> ExecutionOutcome.Failed(outcome!!["output"].string().orEmpty())
                else -> ExecutionOutcome.Running
            },
            trace?.let { InvocationTrace(it.number("recordedCalls") ?: 0, it.number("omittedCalls") ?: 0, it.number("previewBytes") ?: 0) },
        )
    }

    private fun effect(value: JsonObject?): ExecutionEffect? {
        value ?: return null
        fun nested() = value.obj(value["type"].string().orEmpty()) ?: JsonObject(emptyMap())
        return when (value["type"].string()) {
            "invocation" -> ExecutionEffect.Invocation(invocation(nested()))
            "progress" -> ExecutionEffect.Progress(value["progress"].string().orEmpty())
            "serviceControl" -> ExecutionEffect.ServiceControl(nested())
            "serviceInspector" -> ExecutionEffect.ServiceInspector(nested())
            "shoveler" -> ExecutionEffect.Shoveler(nested())
            "video" -> ExecutionEffect.Video(nested())
            "image" -> ExecutionEffect.Image(nested())
            "artifact" -> value["artifact"].string()?.let { ExecutionEffect.Artifact(FileItem(it)) }
            "media" -> value["media"].string()?.let { ExecutionEffect.Media(FileItem(it)) }
            "skill" -> ExecutionEffect.Skill(nested())
            else -> null
        }
    }

    fun invocation(value: JsonObject): Invocation {
        val outcome = value.obj("outcome")
        val preview = value.obj("preview")
        return Invocation(
            value["id"].string() ?: newID(), value["name"].string().orEmpty(), value["purpose"].string().orEmpty(), value["args"] ?: JsonObject(emptyMap()),
            when {
                outcome?.obj("succeeded") != null -> Invocation.Outcome.Succeeded(outcome.obj("succeeded")?.get("_0"))
                outcome?.obj("failed") != null -> Invocation.Outcome.Failed(outcome.obj("failed")?.get("_0").string().orEmpty())
                else -> Invocation.Outcome.Running
            },
            preview?.let { Invocation.Preview(it.flag("argumentsTruncated"), it.flag("resultTruncated"), it.flag("purposeTruncated")) },
            value.obj("sources"),
        )
    }

    private fun prompt(value: JsonObject?): AgentPrompt {
        val outcome = value?.obj("outcome")
        return AgentPrompt(
            value?.get("prompt").string().orEmpty(),
            value?.array("options").orEmpty().mapNotNull { it.string() },
            when (outcome?.get("type").string()) {
                "answered" -> PromptOutcome.Answered(outcome!!["answer"].string().orEmpty(), outcome["resolution"].string())
                "cancelled" -> PromptOutcome.Cancelled(outcome!!["answer"].string().orEmpty(), outcome["resolution"].string())
                else -> PromptOutcome.Pending
            },
            value?.obj("permission"),
        )
    }
}

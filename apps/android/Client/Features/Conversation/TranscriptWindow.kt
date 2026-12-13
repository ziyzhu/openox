package ai.openox.ox.client.features.conversation


sealed interface TranscriptItem {
    val id: String

    data class UserText(override val id: String, val text: String, val attachments: List<FileRef>) : TranscriptItem
    data class UserSkill(override val id: String, val skill: String, val argument: String) : TranscriptItem
    data class AgentContent(override val id: String, val parts: List<AgentPart>) : TranscriptItem
    data class Thinking(override val id: String, val steps: List<ThinkingStep>, val seconds: Int?) : TranscriptItem {
        val completed: Boolean get() = seconds != null
    }
    data class Prompt(
        override val id: String,
        val prompt: String,
        val options: List<String>,
        val answer: String?,
        val resolution: String?,
    ) : TranscriptItem
    data class Compaction(override val id: String, val tokensBefore: Int?) : TranscriptItem
    data class Unsupported(override val id: String, val type: String) : TranscriptItem
}

sealed interface AgentPart {
    data class Text(val markdown: String) : AgentPart
    data class Progress(val text: String) : AgentPart
    data class File(val file: FileRef) : AgentPart
    data class Image(val source: MediaSource) : AgentPart
    data class Video(val source: MediaSource) : AgentPart
    data class Shoveler(val cards: List<ShovelerCard>) : AgentPart
    data class Skill(val skill: SkillSummary) : AgentPart
    data class ServiceControl(val control: ai.openox.ox.client.features.services.ServiceControl) : AgentPart
    data class Widget(val kind: String) : AgentPart
}

sealed interface MediaSource {
    data class Remote(val url: String) : MediaSource
    data class Artifact(val file: FileRef) : MediaSource
}

data class ShovelerCard(val image: String?, val title: String?, val description: String?, val badge: String?, val artifact: FileRef?)

data class SkillSummary(val name: String, val description: String, val instructions: String, val ownerId: String) {
    val id: String get() = "$ownerId:$name"
}

data class FileRef(val name: String, val path: String?, val attachmentId: String?)

sealed interface ThinkingStep {
    data class Reasoning(val text: String) : ThinkingStep
    data class Invocation(val id: String, val name: String, val purpose: String, val outcome: InvocationOutcome, val command: String? = null) : ThinkingStep
}

sealed interface InvocationOutcome {
    data object Running : InvocationOutcome
    data object Succeeded : InvocationOutcome
    data class Failed(val message: String) : InvocationOutcome
}

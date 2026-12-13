package ai.openox.ox.client.features.conversation

import ai.openox.ox.runtime.conversations.WidgetMediaSource
import ai.openox.ox.runtime.conversations.ShovelerCard
import ai.openox.ox.client.features.services.ServiceControl
import ai.openox.ox.platform.models.L10n
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull

object Transcript {
    fun items(blocks: List<JsonObject>, previous: List<JsonObject>, previousItems: List<TranscriptItem>): List<TranscriptItem> {
        val reusable = previous.size == previousItems.size
        return blocks.mapIndexed { index, block ->
            if (reusable && index < previous.size && previous[index] == block) previousItems[index] else item(block, index)
        }
    }

    private fun item(block: JsonObject, index: Int): TranscriptItem {
        val id = block.string("id") ?: "block-$index"
        val kind = block.obj("kind") ?: return TranscriptItem.Unsupported(id, "unknown")
        return when (val type = kind.string("type")) {
            "userText" -> TranscriptItem.UserText(id, kind.string("text").orEmpty(), files(kind.array("attachments")))
            "userSkill" -> {
                val invocation = kind.obj("skillInvocation")
                TranscriptItem.UserSkill(id, invocation?.obj("skill")?.string("name").orEmpty(), invocation?.string("argument").orEmpty())
            }
            "agentContent" -> TranscriptItem.AgentContent(id, kind.array("items").objects().mapNotNull(::part))
            "thinking" -> {
                val trace = kind.obj("trace")
                val started = block.double("createdAt")
                val finished = trace?.double("completedAt")
                val seconds = finished?.let { end -> started?.let { Math.round(end - it).toInt().coerceAtLeast(1) } ?: 1 }
                TranscriptItem.Thinking(id, trace?.array("entries").objects().mapNotNull(::step), seconds)
            }
            "confirm" -> TranscriptItem.Prompt(
                id,
                kind.string("prompt").orEmpty(),
                kind.array("options").strings(),
                kind.string("answer"),
                kind.string("resolution"),
            )
            "contextCompaction" -> TranscriptItem.Compaction(id, kind.obj("contextCompaction")?.int("tokensBefore"))
            else -> TranscriptItem.Unsupported(id, type ?: "unknown")
        }
    }

    private fun part(item: JsonObject): AgentPart? {
        item.string("text")?.let { return AgentPart.Text(it) }
        item.string("progress")?.let { return AgentPart.Progress(it) }
        item.obj("artifact")?.let { return AgentPart.File(fileRef(it, attachment = false)) }
        item.string("artifact")?.let { return AgentPart.File(FileRef(displayName(it), path = it, attachmentId = null)) }
        item.obj("image")?.obj("source")?.let(::media)?.let { return AgentPart.Image(it) }
        item.obj("video")?.obj("source")?.let(::media)?.let { return AgentPart.Video(it) }
        item.obj("shoveler")?.let { shoveler ->
            return AgentPart.Shoveler(shoveler.array("cards").objects().map { card ->
                ShovelerCard(card.string("image"), card.string("title"), card.string("description"), card.string("badge"), artifact(card["artifact"]))
            })
        }
        item.obj("serviceInspector")?.let { link ->
            val domain = link.string("domain") ?: return null
            return AgentPart.ServiceInspector(domain, link.string("serviceName") ?: domain, link.string("pageID"))
        }
        item.obj("serviceControl")?.let { control ->
            val decoded = ServiceControl.decode(control)
            return if (decoded == null || decoded is ServiceControl.Login) null else AgentPart.ServiceControl(decoded)
        }
        item.obj("skill")?.let { skill ->
            val owner = skill.obj("source")?.let { source ->
                when {
                    "system" in source -> "system"
                    "user" in source -> "user"
                    else -> source.obj("repository")?.string("id")?.let { "repository:$it" } ?: "user"
                }
            } ?: "user"
            return AgentPart.Skill(SkillSummary(skill.string("name").orEmpty(), skill.string("description").orEmpty(), skill.string("instructions").orEmpty(), owner))
        }
        return AgentPart.Widget(item.keys.firstOrNull() ?: "content")
    }

    private fun media(source: JsonObject): WidgetMediaSource? = when (source.string("type")) {
        "remote" -> source.string("url")?.let(WidgetMediaSource::Remote)
        "artifact" -> artifact(source["artifact"])?.let(WidgetMediaSource::Artifact)
        else -> null
    }

    private fun artifact(value: JsonElement?): FileRef? = when (value) {
        is JsonObject -> fileRef(value, attachment = false)
        is JsonPrimitive -> value.contentOrNull?.let { FileRef(displayName(it), path = it, attachmentId = null) }
        else -> null
    }

    private fun step(entry: JsonObject): ThinkingStep? = when (entry.string("kind")) {
        "reasoning" -> entry.obj("reasoning")?.string("text")?.let(ThinkingStep::Reasoning)
        "invocation" -> entry.obj("invocation")?.let { invocation ->
            ThinkingStep.Invocation(
                invocation.string("id").orEmpty(),
                invocation.string("name").orEmpty(),
                invocation.string("purpose").orEmpty(),
                outcome(invocation.obj("outcome")),
                invocation.obj("args")?.string("command")?.takeIf { invocation.string("name") == "bash" },
            )
        }
        else -> null
    }

    private fun outcome(value: JsonObject?): InvocationOutcome = when {
        value == null || "running" in value -> InvocationOutcome.Running
        "failed" in value -> InvocationOutcome.Failed(value.obj("failed")?.string("_0").orEmpty())
        else -> InvocationOutcome.Succeeded
    }

    private fun files(values: JsonArray?): List<FileRef> = values.orEmpty().mapNotNull { element ->
        when (element) {
            is JsonObject -> fileRef(element, attachment = true)
            is JsonPrimitive -> element.contentOrNull?.let { FileRef(displayName(it), path = null, attachmentId = it) }
            else -> null
        }
    }

    private fun displayName(stored: String): String {
        val name = stored.substringAfterLast('/')
        return if (GENERATED.matches(name)) "Attachment.${name.substringAfterLast('.', "file")}" else name
    }

    private val GENERATED = Regex("""file-[0-9A-Fa-f-]{36}(\.[A-Za-z0-9]+)?""")

    private fun fileRef(file: JsonObject, attachment: Boolean): FileRef {
        val name = file.string("fileURL")?.substringAfterLast('/')?.takeIf { it.isNotEmpty() } ?: file.string("fileName").orEmpty()
        val path = file.string("virtualPath")
        return FileRef(name, path = path, attachmentId = if (attachment || path == null) file.string("fileName") else null)
    }

    private fun JsonObject.string(key: String) = (this[key] as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull
    private fun JsonObject.double(key: String) = (this[key] as? JsonPrimitive)?.contentOrNull?.toDoubleOrNull()
    private fun JsonObject.int(key: String) = (this[key] as? JsonPrimitive)?.contentOrNull?.toDoubleOrNull()?.toInt()
    private fun JsonObject.obj(key: String) = this[key] as? JsonObject
    private fun JsonObject.array(key: String) = this[key] as? JsonArray
    private fun JsonArray?.objects(): List<JsonObject> = this?.filterIsInstance<JsonObject>().orEmpty()
    private fun JsonArray?.strings(): List<String> =
        this?.mapNotNull { element: JsonElement -> (element as? JsonPrimitive)?.contentOrNull }.orEmpty()
}

object ConversationBlock {
    fun responseText(parts: List<AgentPart>): String = parts.map(::responseText).filter { it.isNotBlank() }.joinToString("\n\n")

    private fun responseText(part: AgentPart): String = when (part) {
        is AgentPart.Text -> part.markdown.trim()
        is AgentPart.Progress -> part.text
        is AgentPart.File -> "${L10n.string("File")}: ${part.file.name}"
        is AgentPart.Image -> "${L10n.string("Image")}: ${mediaText(part.source)}"
        is AgentPart.Video -> "${L10n.string("Video")}: ${mediaText(part.source)}"
        is AgentPart.Shoveler -> part.cards.mapIndexed { index, card ->
            val details = listOfNotNull(card.title, card.badge, card.description, card.artifact?.name).filter { it.isNotBlank() }.joinToString("\n")
            "${index + 1}. ${details.ifEmpty { L10n.string("Image") }}"
        }.joinToString("\n\n")
        is AgentPart.ServiceControl -> serviceControlText(part.control)
        is AgentPart.Skill -> if (part.skill.ownerId == "system") "" else listOf(part.skill.name, part.skill.description).filter { it.isNotEmpty() }.joinToString("\n")
        is AgentPart.ServiceInspector -> ""
        is AgentPart.Widget -> ""
    }

    private fun mediaText(source: WidgetMediaSource): String = when (source) {
        is WidgetMediaSource.Remote -> source.url
        is WidgetMediaSource.Artifact -> source.file.name
    }

    private fun serviceControlText(control: ServiceControl): String {
        val name = control.serviceName ?: control.domain
        return when (control) {
            is ServiceControl.Login -> "${L10n.string("Log in")}: $name"
            is ServiceControl.BotControl -> "${L10n.string("Verification")}: $name"
            is ServiceControl.Payment -> "${L10n.string("Payment")}: $name"
        }
    }
}

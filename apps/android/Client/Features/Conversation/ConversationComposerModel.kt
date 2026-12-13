package ai.openox.ox.client.features.conversation

import ai.openox.ox.android.remote.SkillRow
import ai.openox.ox.diagnostics.OxLog
import androidx.compose.foundation.text.input.TextFieldState
import androidx.compose.foundation.text.input.clearText
import androidx.compose.foundation.text.input.setTextAndPlaceCursorAtEnd
import java.util.UUID
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update

/** The composer's draft text, attachments and slash or mention surface, as iOS ConversationComposerModel. */
class ConversationComposerModel {
    data class SlashInvocation(val skill: SkillRow, val command: String, val argument: String)

    sealed interface Surface {
        data object None : Surface
        data object Attachments : Surface
        data class Mention(val query: String) : Surface
        data class Slash(val query: String) : Surface
    }

    data class Message(val id: String, val text: String, val attachments: List<Attachment>)

    val draftText = TextFieldState()

    private val _draftAttachments = MutableStateFlow<List<Attachment>>(emptyList())
    val draftAttachments: StateFlow<List<Attachment>> = _draftAttachments.asStateFlow()

    var draftID: String = UUID.randomUUID().toString()
        private set

    private var attachmentMenuPresented = false
    private var attachmentSequence = 0L

    val draft: String get() = draftText.text.toString()

    val isEmpty: Boolean get() = draft.isBlank() && _draftAttachments.value.isEmpty()

    val canSubmit: Boolean get() = draft.isNotBlank() || _draftAttachments.value.isNotEmpty()

    val surface: Surface
        get() {
            if (attachmentMenuPresented) return Surface.Attachments
            activeMention?.let { return Surface.Mention(it) }
            activeSlash?.let { return Surface.Slash(it) }
            return Surface.None
        }

    fun slashSuggestions(skills: List<SkillRow>): List<SkillRow> {
        val query = (surface as? Surface.Slash)?.query?.lowercase() ?: return emptyList()
        return skills.filter { query.isEmpty() || it.name.lowercase().contains(query) }
    }

    val websiteURL: String?
        get() {
            if (surface != Surface.None || _draftAttachments.value.isNotEmpty()) return null
            val value = draft.trim()
            if (!value.contains("://") && !WEBSITE.matches(value)) return null
            return if (value.contains("://")) value else "https://$value"
        }

    fun slashInvocation(skills: List<SkillRow>, draft: String = this.draft): SlashInvocation? {
        if (!draft.startsWith("/")) return null
        val commandEnd = draft.indexOfFirst { it.isWhitespace() }.takeIf { it >= 0 } ?: draft.length
        val name = draft.substring(1, commandEnd)
        val skill = skills.firstOrNull { it.name.equals(name, ignoreCase = true) } ?: return null
        return SlashInvocation(skill, draft.substring(0, commandEnd), draft.substring(commandEnd).trim())
    }

    private val activeMention: String?
        get() {
            val text = draft
            val at = text.lastIndexOf('@')
            if (at < 0 || (at > 0 && !text[at - 1].isWhitespace())) return null
            val token = text.substring(at + 1)
            return token.takeUnless { it.any(Char::isWhitespace) }
        }

    private val activeSlash: String?
        get() {
            val text = draft
            if (!text.startsWith("/")) return null
            return text.drop(1).takeUnless { it.any(Char::isWhitespace) }
        }

    fun replaceDraft(text: String) {
        draftText.setTextAndPlaceCursorAtEnd(text)
    }

    fun restore(text: String, attachments: List<Attachment>) {
        val current = draft.trim()
        replaceDraft(if (current.isEmpty()) text else "$text\n\n$current")
        val restored = attachments.filter { file -> _draftAttachments.value.none { it.id == file.id } }
        _draftAttachments.update { restored + it }
        attachmentMenuPresented = false
        OxLog.info("ConversationComposer.restore", "draft" to draftID, "chars" to text.length, "attachments" to restored.size, "merged" to current.isNotEmpty())
    }

    fun appendDictation(text: String) {
        replaceDraft(draft + dictationSeparator(text) + text)
    }

    fun dictationSeparator(before: String): String {
        val last = draft.lastOrNull() ?: return ""
        val first = before.firstOrNull() ?: return ""
        if (last.isWhitespace()) return ""
        return if (last.joinsWithoutSpace || first.joinsWithoutSpace) "" else " "
    }

    fun setAttachmentMenuPresented(presented: Boolean) {
        attachmentMenuPresented = presented
    }

    fun attach(files: List<Pair<String, ByteArray>>) {
        _draftAttachments.update { current -> current + files.map { (name, bytes) -> Attachment(++attachmentSequence, name, bytes) } }
    }

    fun removeDraftAttachment(item: Attachment) {
        _draftAttachments.update { current -> current.filterNot { it.id == item.id } }
        OxLog.info("ConversationComposer.attachment", "action" to "remove", "draft" to draftID, "item" to item.id)
    }

    fun takeMessage(text: String? = null): Message? {
        if (!canSubmit) return null
        val message = Message(draftID, (text ?: draft).trim(), _draftAttachments.value)
        clearDraft()
        return message
    }

    fun discardDraft() = clearDraft()

    private fun clearDraft() {
        draftText.clearText()
        _draftAttachments.value = emptyList()
        attachmentMenuPresented = false
        draftID = UUID.randomUUID().toString()
    }

    private companion object {
        val WEBSITE = Regex("""^[^/?#\s]+\.[a-z]{2,}(?:[/?#].*)?$""", RegexOption.IGNORE_CASE)
    }
}

private val Char.joinsWithoutSpace: Boolean
    get() = code in 0x0E00..0x0EFF || code in 0x2E80..0x9FFF || code in 0xF900..0xFAFF || code in 0xFE30..0xFE4F || code in 0xFF00..0xFFEF

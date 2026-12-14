package ai.openox.ox.runtime.conversations

import java.security.MessageDigest
import java.util.UUID

/** Identifiers are uppercase UUID strings, matching Swift uuidString, as iOS ConversationTypes. */
@JvmInline value class ConversationID(val rawValue: String = newID())

@JvmInline value class SubmissionID(val rawValue: String = newID())

@JvmInline value class TurnID(val rawValue: String = newID())

@JvmInline value class StepID(val rawValue: String = newID())

@JvmInline value class AgentGenerationID(val rawValue: String = newID())

@JvmInline value class RenderBlockID(val rawValue: String)

@JvmInline value class RunID(val rawValue: String = newID())

internal fun newID(): String = UUID.randomUUID().toString().uppercase()

/** How one submitted message ended, as iOS ConversationSubmissionOutcome. */
sealed interface ConversationSubmissionOutcome {
    data class Completed(val text: String) : ConversationSubmissionOutcome
    data class Failed(val message: String) : ConversationSubmissionOutcome
    data object Cancelled : ConversationSubmissionOutcome
    data object NeedsAttention : ConversationSubmissionOutcome

    val logLabel: String get() = when (this) {
        is Completed -> "completed"
        is Failed -> "failed"
        Cancelled -> "cancelled"
        NeedsAttention -> "needsAttention"
    }
}

enum class ConversationRetention { Persisted, Temporary }

enum class ConversationPromptPresentation { Conversation, Application }

data class ConversationPendingPrompt(val id: String, val prompt: String, val options: List<String>, val presentation: ConversationPromptPresentation)

/** Deterministic UUIDs from a path, byte-identical to iOS StableID (SHA-256 prefix with version 5 and RFC 4122 variant). */
object StableID {
    fun uuid(path: String): String {
        val bytes = MessageDigest.getInstance("SHA-256").digest(path.toByteArray()).copyOf(16)
        bytes[6] = ((bytes[6].toInt() and 0x0F) or 0x50).toByte()
        bytes[8] = ((bytes[8].toInt() and 0x3F) or 0x80).toByte()
        val hex = bytes.joinToString("") { "%02X".format(it) }
        return "${hex.substring(0, 8)}-${hex.substring(8, 12)}-${hex.substring(12, 16)}-${hex.substring(16, 20)}-${hex.substring(20)}"
    }
}

/** Swift Codable encodes Date as seconds since 2001; Android keeps seconds since 1970 in memory. */
object ConversationDates {
    private const val REFERENCE = 978_307_200.0

    fun encode(seconds: Double): Double = seconds - REFERENCE

    fun decode(reference: Double): Double = reference + REFERENCE

    fun now(): Double = System.currentTimeMillis() / 1000.0
}

data class ConversationContinuation(
    val meta: ConversationMeta,
    val turns: List<Turn>,
    val intent: String,
    val attachments: List<ai.openox.ox.runtime.files.FileItem>,
    val skillInvocation: UserSkillInvocation?,
)

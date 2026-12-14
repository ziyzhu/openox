package ai.openox.ox.platform

import ai.openox.ox.diagnostics.OxLog
import android.content.Context
import androidx.core.content.edit

/**
 * When to ask for a Play review: after the 3rd, 7th and 14th conversation, once each, when that conversation's first
 * reply completed, as iOS ConversationReview.
 */
object ConversationReview {
    private const val STORE = "review"
    private const val CONVERSATIONS = "review.startedConversations"
    private const val ATTEMPTS = "review.attemptedMilestones"
    private val MILESTONES = listOf(3, 7, 14)

    fun recordStart(context: Context, firstSubmissionID: String) {
        val preferences = context.getSharedPreferences(STORE, Context.MODE_PRIVATE)
        val conversations = started(context)
        if (conversations.size > 14 || firstSubmissionID in conversations) return
        val next = conversations + firstSubmissionID
        preferences.edit { putString(CONVERSATIONS, next.joinToString("\n")) }
        OxLog.info("conversationReview.started", "ordinal" to next.size)
    }

    /** The milestone this conversation reaches, when it is the latest started one and holds exactly one completed exchange. */
    fun eligibleMilestone(context: Context, firstSubmissionID: String?, turns: Int, completed: Boolean): Int? {
        val conversations = started(context)
        val ordinal = conversations.size
        if (ordinal !in MILESTONES || ordinal in attempts(context) || turns != 2 || !completed) return null
        if (firstSubmissionID == null || conversations.lastOrNull() != firstSubmissionID) return null
        return ordinal
    }

    fun recordAttempt(context: Context, milestone: Int): Boolean {
        val attempts = attempts(context)
        if (milestone !in MILESTONES || milestone in attempts) return false
        context.getSharedPreferences(STORE, Context.MODE_PRIVATE).edit { putString(ATTEMPTS, (attempts + milestone).joinToString(",")) }
        OxLog.info("conversationReview.requestAttempt", "milestone" to milestone)
        return true
    }

    private fun started(context: Context): List<String> =
        context.getSharedPreferences(STORE, Context.MODE_PRIVATE).getString(CONVERSATIONS, null)?.split("\n")?.filter { it.isNotEmpty() }.orEmpty()

    private fun attempts(context: Context): List<Int> =
        context.getSharedPreferences(STORE, Context.MODE_PRIVATE).getString(ATTEMPTS, null)?.split(",")?.mapNotNull { it.toIntOrNull() }.orEmpty()
}

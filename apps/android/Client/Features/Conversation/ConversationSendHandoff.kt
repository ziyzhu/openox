package ai.openox.ox.client.features.conversation

import androidx.compose.animation.core.LinearEasing
import androidx.compose.animation.core.Spring
import androidx.compose.animation.core.spring
import androidx.compose.animation.core.tween
import androidx.compose.ui.geometry.Rect

/** The sent message rising from the composer into its transcript row, as iOS ConversationSendHandoff. */
sealed interface ConversationSendHandoff {
    data class Capture(val submissionID: String, val originY: Float, val readingHistory: Boolean, val frame: Rect? = null)

    data object Idle : ConversationSendHandoff
    data class WaitingForAnchor(val capture: Capture) : ConversationSendHandoff
    data class Positioned(val capture: Capture, val offset: Float, val anchorTop: Float) : ConversationSendHandoff
    data class Animating(val id: String) : ConversationSendHandoff

    val submissionID: String?
        get() = when (this) {
            Idle -> null
            is WaitingForAnchor -> capture.submissionID
            is Positioned -> capture.submissionID
            is Animating -> id
        }

    fun measure(frame: Rect, submissionID: String): ConversationSendHandoff {
        if (this !is WaitingForAnchor || capture.submissionID != submissionID) return this
        return WaitingForAnchor(capture.copy(frame = frame))
    }

    companion object {
        val rise = spring<Float>(dampingRatio = Spring.DampingRatioNoBouncy, stiffness = 632f)
        val reveal = tween<Float>(durationMillis = 120, easing = LinearEasing)
        const val REVEAL_START_OPACITY = 0.2f
    }
}

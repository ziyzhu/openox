package ai.openox.ox.platform

import ai.openox.ox.diagnostics.OxLog
import androidx.compose.runtime.Composable
import androidx.compose.runtime.remember
import androidx.compose.ui.hapticfeedback.HapticFeedback
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.platform.LocalHapticFeedback

class Haptics(private val driver: HapticFeedback) {
    enum class Event(val label: String) {
        ConversationOpened("conversationOpened"),
        Copy("copy"),
        FileSaveFailed("fileSaveFailed"),
        FileSaved("fileSaved"),
        MenuOpened("menuOpened"),
        ModelSelected("modelSelected"),
        RequestAnswered("requestAnswered"),
        Send("send"),
        ServiceAttached("serviceAttached"),
        SidebarSettled("sidebarSettled"),
        SpeechActionChanged("speechActionChanged"),
        SpeechCancelled("speechCancelled"),
        SpeechFailed("speechFailed"),
        SpeechStarted("speechStarted"),
        SpeechStopped("speechStopped"),
        Stop("stop"),
    }

    fun impact(event: Event) {
        OxLog.debug("haptics.impact", "event" to event.label)
        driver.performHapticFeedback(
            when (event) {
                Event.ConversationOpened, Event.Send, Event.SpeechStarted, Event.SpeechStopped -> HapticFeedbackType.Confirm
                Event.MenuOpened -> HapticFeedbackType.LongPress
                else -> HapticFeedbackType.ContextClick
            },
        )
    }

    fun selection(event: Event) {
        OxLog.debug("haptics.selection", "event" to event.label)
        driver.performHapticFeedback(HapticFeedbackType.SegmentTick)
    }

    fun success(event: Event) {
        OxLog.debug("haptics.success", "event" to event.label)
        driver.performHapticFeedback(HapticFeedbackType.Confirm)
    }

    fun error(event: Event) {
        OxLog.debug("haptics.error", "event" to event.label)
        driver.performHapticFeedback(HapticFeedbackType.Reject)
    }
}

@Composable
fun rememberHaptics(): Haptics {
    val driver = LocalHapticFeedback.current
    return remember(driver) { Haptics(driver) }
}

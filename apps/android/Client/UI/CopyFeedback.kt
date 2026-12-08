package ai.openox.ox.client.ui

import ai.openox.ox.android.Platform
import ai.openox.ox.diagnostics.OxLog
import ai.openox.ox.platform.Haptics
import ai.openox.ox.platform.rememberHaptics
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

/** Copies text and briefly reports it as copied, as iOS CopyFeedback. */
class CopyFeedback(private val platform: Platform, private val haptics: Haptics, private val scope: CoroutineScope) {
    var didCopy by mutableStateOf(false)
        private set
    private var resetTask: Job? = null

    fun copy(text: String, logMessage: String, vararg fields: Pair<String, Any?>) {
        platform.copy(text)
        OxLog.info(logMessage, *fields)
        haptics.impact(Haptics.Event.Copy)
        resetTask?.cancel()
        didCopy = true
        resetTask = scope.launch {
            delay(1_000)
            didCopy = false
        }
    }
}

@Composable
fun rememberCopyFeedback(platform: Platform): CopyFeedback {
    val haptics = rememberHaptics()
    val scope = rememberCoroutineScope()
    return remember(platform, haptics, scope) { CopyFeedback(platform, haptics, scope) }
}

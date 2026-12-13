package ai.openox.ox.client.features.conversation

import ai.openox.ox.R
import ai.openox.ox.client.ui.LocalOxColors
import ai.openox.ox.client.ui.OxSpacing
import ai.openox.ox.client.ui.glass
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.gestures.awaitEachGesture
import androidx.compose.foundation.gestures.awaitFirstDown
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableLongStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.runtime.withFrameMillis
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.layout.LayoutCoordinates
import androidx.compose.ui.layout.onGloballyPositioned
import androidx.compose.ui.layout.positionInRoot
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.CustomAccessibilityAction
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.customActions
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.unit.dp
import kotlin.math.PI
import kotlin.math.abs
import kotlin.math.hypot
import kotlin.math.roundToInt
import kotlin.math.sin
import kotlin.math.sqrt

/** Reports press, drag and release on the microphone control in root coordinates, as iOS HoldToTalkArea. */
fun Modifier.holdToTalkArea(
    canBegin: () -> Boolean,
    onPress: () -> Unit,
    onMove: (Offset, Float) -> Unit,
    onLift: () -> Unit,
    onCancel: () -> Unit,
): Modifier {
    var coordinates: LayoutCoordinates? = null
    return onGloballyPositioned { coordinates = it }.pointerInput(Unit) {
        awaitEachGesture {
            val down = awaitFirstDown(requireUnconsumed = false)
            if (!canBegin()) return@awaitEachGesture
            val origin = coordinates?.positionInRoot() ?: Offset.Zero
            onPress()
            while (true) {
                val event = awaitPointerEvent()
                val change = event.changes.firstOrNull { it.id == down.id }
                if (change == null) {
                    onCancel()
                    return@awaitEachGesture
                }
                val point = origin + change.position
                val distance = hypot(change.position.x - down.position.x, change.position.y - down.position.y)
                onMove(point, distance)
                if (!change.pressed) {
                    onLift()
                    return@awaitEachGesture
                }
            }
        }
    }
}

/** A dot-matrix waveform following the input level, or a loader while preparing, as iOS HoldToTalkWaveform. */
@Composable
fun HoldToTalkWaveform(speech: ConversationSpeechInput, modifier: Modifier = Modifier) {
    val accent = if (speech.selection == ConversationSpeechInput.ReleaseAction.Cancel) MaterialTheme.colorScheme.error else MaterialTheme.colorScheme.primary
    val status = speech.status()
    val stopAndSend = stringResource(R.string.speech_stop_send)
    val cancel = stringResource(R.string.cancel)
    Box(
        modifier.fillMaxWidth().height(22.dp).clearAndSetSemantics {
            contentDescription = status
            customActions = listOf(
                CustomAccessibilityAction(stopAndSend) { speech.finish(); true },
                CustomAccessibilityAction(cancel) { speech.cancel("accessibilityCancel"); true },
            )
        }.testTag("conversation.speechStatus"),
        contentAlignment = Alignment.Center,
    ) {
        if (!speech.isRecording) {
            CircularProgressIndicator(Modifier.size(16.dp), strokeWidth = 2.dp, color = accent)
            return@Box
        }
        var time by remember { mutableLongStateOf(0L) }
        LaunchedEffect(Unit) { while (true) withFrameMillis { time = it } }
        val level by rememberUpdatedState(speech.level)
        Canvas(Modifier.fillMaxWidth().height(22.dp)) {
            val cell = 3.dp.toPx()
            val columns = maxOf((size.width / 6.dp.toPx()).toInt(), 2)
            val spacing = (size.width - cell) / (columns - 1)
            val seconds = time / 1000.0
            for (column in 0 until columns) {
                val envelope = 0.35 + 0.65 * sin(column.toDouble() / (columns - 1) * PI)
                val variation = 0.5 + 0.5 * abs(sin(seconds * 4 + column * 0.55))
                val height = (sqrt(level.toDouble()) * envelope * variation * 2).roundToInt()
                for (row in -2..2) {
                    val y = size.height / 2 + row * 4.5.dp.toPx() - cell / 2
                    drawRoundRect(
                        accent.copy(alpha = if (abs(row) <= height) 1f else 0.12f),
                        topLeft = Offset(column * spacing, y),
                        size = Size(cell, cell),
                        cornerRadius = CornerRadius(0.75.dp.toPx()),
                    )
                }
            }
        }
    }
}

@Composable
private fun ConversationSpeechInput.status(): String {
    val send = destination == ConversationSpeechInput.Destination.Send
    return when (val current = state) {
        ConversationSpeechInput.State.Idle -> ""
        is ConversationSpeechInput.State.Preparing, is ConversationSpeechInput.State.Starting -> stringResource(R.string.speech_preparing)
        ConversationSpeechInput.State.Finalizing -> stringResource(if (send) R.string.speech_transcribing_sending else R.string.speech_transcribing)
        is ConversationSpeechInput.State.Recording -> when (current.trigger) {
            ConversationSpeechInput.Trigger.Hold(ConversationSpeechInput.ReleaseAction.Cancel) -> stringResource(R.string.speech_release_cancel)
            is ConversationSpeechInput.Trigger.Hold -> stringResource(if (send) R.string.speech_release_send else R.string.speech_release_draft)
            ConversationSpeechInput.Trigger.Tap -> stringResource(if (send) R.string.speech_tap_send else R.string.speech_tap_draft)
        }
    }
}

/** The status capsule above the composer while talking, as iOS HoldToTalkStatus. */
@Composable
fun HoldToTalkStatus(speech: ConversationSpeechInput, modifier: Modifier = Modifier) {
    val cancelling = speech.selection == ConversationSpeechInput.ReleaseAction.Cancel
    Row(
        modifier.glass(CircleShape).then(if (cancelling) Modifier.background(MaterialTheme.colorScheme.error.copy(alpha = 0.18f), CircleShape) else Modifier)
            .padding(horizontal = OxSpacing.md, vertical = OxSpacing.sm).clearAndSetSemantics {},
        horizontalArrangement = Arrangement.spacedBy(OxSpacing.sm),
    ) {
        Text(speech.status(), style = MaterialTheme.typography.labelLarge, color = if (cancelling) MaterialTheme.colorScheme.error else MaterialTheme.colorScheme.onSurface, maxLines = 1)
        if (speech.state == ConversationSpeechInput.State.Recording(ConversationSpeechInput.Trigger.Hold(ConversationSpeechInput.ReleaseAction.Send))) {
            Text(stringResource(R.string.speech_slide_cancel), style = MaterialTheme.typography.labelLarge, color = LocalOxColors.current.secondary, maxLines = 1)
        }
    }
}

/** The existing draft, muted, followed by the live transcript, as iOS HoldToTalkTranscript. */
@Composable
fun HoldToTalkTranscript(draft: String, separator: String, transcript: String, modifier: Modifier = Modifier) {
    val muted = LocalOxColors.current.muted
    val text = buildAnnotatedString {
        withStyle(SpanStyle(color = muted)) { append(draft) }
        withStyle(SpanStyle(color = MaterialTheme.colorScheme.onSurface)) { append(separator + transcript) }
    }
    Text(
        text.subSequence(maxOf(0, text.length - TRANSCRIPT_TAIL), text.length),
        style = MaterialTheme.typography.bodyLarge,
        maxLines = 3,
        overflow = TextOverflow.StartEllipsis,
        modifier = modifier.fillMaxWidth().testTag("conversation.speechTranscript"),
    )
}

private const val TRANSCRIPT_TAIL = 600

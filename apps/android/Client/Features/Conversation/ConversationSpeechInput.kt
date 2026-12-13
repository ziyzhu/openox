package ai.openox.ox.client.features.conversation

import ai.openox.ox.R
import ai.openox.ox.diagnostics.OxLog
import ai.openox.ox.platform.Haptics
import android.content.Context
import android.os.SystemClock
import androidx.compose.runtime.Stable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Rect
import java.util.UUID
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

/** Hold-to-talk and tap-to-talk voice input over [OnDeviceSpeechRecording], as iOS ConversationSpeechInput. */
@Stable
class ConversationSpeechInput(
    private val context: Context,
    private val scope: CoroutineScope,
    private val haptics: Haptics,
    private val requestPermission: suspend () -> Boolean,
    private val keepScreenOn: (Boolean) -> Unit,
) {
    enum class ReleaseAction { Send, Cancel }

    sealed interface Trigger {
        data class Hold(val action: ReleaseAction) : Trigger
        data object Tap : Trigger

        val logName: String get() = if (this is Hold) "hold" else "tap"
    }

    enum class Destination { Send, Draft }

    sealed interface Outcome {
        val text: String

        data class Finished(override val text: String) : Outcome
        data class Interrupted(override val text: String) : Outcome
    }

    sealed interface State {
        data object Idle : State
        data class Preparing(val trigger: Trigger?) : State
        data class Starting(val trigger: Trigger) : State
        data class Recording(val trigger: Trigger) : State
        data object Finalizing : State
    }

    data class Notice(val message: Int, val isError: Boolean = false)

    var state by mutableStateOf<State>(State.Idle)
        private set
    var level by mutableFloatStateOf(0f)
        private set
    var transcript by mutableStateOf("")
        private set
    var destination by mutableStateOf(Destination.Send)
        private set
    var notice by mutableStateOf<Notice?>(null)
    var composerFrame: Rect = Rect.Zero

    private var pressedAt = 0L
    private var recordingStartedAt = 0L
    private var session: OnDeviceSpeechRecording? = null
    private var sessionID: String? = null
    private var task: Job? = null
    private var deadline: Job? = null
    private var completion: ((Outcome) -> Unit)? = null

    val isPresented: Boolean get() = state != State.Idle
    val isRecording: Boolean get() = state is State.Recording

    val selection: ReleaseAction
        get() = ((state as? State.Recording)?.trigger as? Trigger.Hold)?.action ?: ReleaseAction.Send

    val isHandsFree: Boolean
        get() = when (val current = state) {
            is State.Preparing -> current.trigger == Trigger.Tap
            is State.Starting -> current.trigger == Trigger.Tap
            is State.Recording -> current.trigger == Trigger.Tap
            else -> false
        }

    val showsCancel: Boolean get() = state == State.Preparing(null) || isHandsFree

    fun begin(trigger: Trigger, destination: Destination, completion: (Outcome) -> Unit) {
        if (state != State.Idle) return
        val id = UUID.randomUUID().toString()
        val recording = OnDeviceSpeechRecording(context)
        val locale = SpeechLanguage.locale(context)
        sessionID = id
        session = recording
        this.completion = completion
        this.destination = destination
        pressedAt = SystemClock.elapsedRealtime()
        state = State.Preparing(trigger)
        level = 0f
        transcript = ""
        notice = null
        OxLog.info("SpeechInput.prepare", "session" to id, "locale" to locale.toLanguageTag(), "trigger" to trigger.logName, "destination" to destination.name.lowercase())
        task = scope.launch {
            try {
                val prompted = recording.prepare(requestPermission)
                if (sessionID != id) return@launch
                val requested = (state as? State.Preparing)?.trigger
                if (prompted || requested == null) {
                    cancel("prepared")
                    notice = Notice(R.string.speech_ready)
                    return@launch
                }
                state = State.Starting(requested)
                recording.start(locale, onTranscript = { text -> if (sessionID == id) transcript = text },
                    onLevel = { value -> if (sessionID == id) level = value },
                    onFailure = { error -> if (sessionID == id) fail(error) })
                val starting = state as? State.Starting ?: return@launch
                recordingStartedAt = SystemClock.elapsedRealtime()
                state = State.Recording(starting.trigger)
                keepScreenOn(true)
                haptics.impact(Haptics.Event.SpeechStarted)
                setDeadline(300, R.string.speech_limit)
                OxLog.info("SpeechInput.recording", "session" to id, "trigger" to starting.trigger.logName, "startupMs" to SystemClock.elapsedRealtime() - pressedAt)
            } catch (error: CancellationException) {
                recording.cancel()
                throw error
            } catch (error: SpeechInputError) {
                if (sessionID == id) fail(error)
            }
        }
        setDeadline(180, R.string.speech_setup_timeout)
    }

    fun move(point: Offset, distance: Float) {
        val current = ((state as? State.Recording)?.trigger as? Trigger.Hold)?.action ?: return
        val action = if (distance >= 32f && exitsComposer(point, current)) ReleaseAction.Cancel else ReleaseAction.Send
        if (action == current) return
        state = State.Recording(Trigger.Hold(action))
        haptics.selection(Haptics.Event.SpeechActionChanged)
        OxLog.info("SpeechInput.selection", "action" to action.name.lowercase())
    }

    private fun exitsComposer(point: Offset, current: ReleaseAction): Boolean {
        if (composerFrame.isEmpty) return false
        val slack = if (current == ReleaseAction.Cancel) 0f else 12f
        return point.y < composerFrame.top - slack || point.x < composerFrame.left - slack
    }

    fun lift() {
        val held = SystemClock.elapsedRealtime() - pressedAt
        val tap = held < TAP_MS
        when (val current = state) {
            is State.Preparing -> when {
                current.trigger !is Trigger.Hold -> return
                tap -> state = State.Preparing(Trigger.Tap)
                else -> {
                    cancel("releasedBeforeStart")
                    notice = Notice(R.string.speech_no_speech)
                    haptics.impact(Haptics.Event.SpeechCancelled)
                }
            }
            is State.Starting -> when {
                current.trigger !is Trigger.Hold -> return
                tap -> state = State.Starting(Trigger.Tap)
                else -> {
                    cancel("releasedBeforeStart")
                    notice = Notice(R.string.speech_no_speech)
                    haptics.impact(Haptics.Event.SpeechCancelled)
                }
            }
            is State.Recording -> when (current.trigger) {
                Trigger.Hold(ReleaseAction.Cancel) -> {
                    cancel("slideCancel")
                    haptics.impact(Haptics.Event.SpeechCancelled)
                }
                Trigger.Hold(ReleaseAction.Send) -> if (tap) state = State.Recording(Trigger.Tap) else finish()
                else -> return
            }
            else -> return
        }
        OxLog.info("SpeechInput.lift", "heldMs" to held, "handsFree" to isHandsFree)
    }

    fun finish() {
        val trigger = (state as? State.Recording)?.trigger ?: return
        val recording = session ?: return
        val id = sessionID ?: return
        state = State.Finalizing
        level = 0f
        haptics.impact(Haptics.Event.SpeechStopped)
        OxLog.info("SpeechInput.finish", "session" to id, "trigger" to trigger.logName, "durationMs" to SystemClock.elapsedRealtime() - recordingStartedAt)
        setDeadline(15, R.string.speech_transcription_timeout)
        task = scope.launch {
            try {
                delay(CAPTURE_TAIL_MS)
                val text = recording.finish()
                if (sessionID != id) return@launch
                val completion = completion
                cancel("finished")
                if (text.isBlank()) {
                    notice = Notice(R.string.speech_no_speech)
                    return@launch
                }
                OxLog.info("SpeechInput.completed", "session" to id, "chars" to text.length)
                completion?.invoke(Outcome.Finished(text))
            } catch (error: CancellationException) {
                throw error
            } catch (error: SpeechInputError) {
                if (sessionID == id) fail(error)
            }
        }
    }

    fun interrupt(reason: String) {
        when (state) {
            State.Idle -> Unit
            is State.Preparing -> {
                OxLog.info("SpeechInput.interrupt", "reason" to reason, "state" to "preparing")
                state = State.Preparing(null)
            }
            else -> stop(reason, Notice(R.string.speech_interrupted))
        }
    }

    fun cancel(reason: String) {
        if (!isPresented) return
        OxLog.info("SpeechInput.cancel", "reason" to reason)
        sessionID = null
        task?.cancel()
        task = null
        deadline?.cancel()
        deadline = null
        session?.cancel()
        session = null
        completion = null
        state = State.Idle
        level = 0f
        transcript = ""
        keepScreenOn(false)
    }

    private fun fail(error: SpeechInputError) {
        OxLog.error("SpeechInput.failed", "state" to state::class.simpleName, "error" to error::class.simpleName)
        stop("error", Notice(error.text, isError = true))
        haptics.error(Haptics.Event.SpeechFailed)
    }

    private fun setDeadline(seconds: Int, message: Int) {
        deadline?.cancel()
        deadline = scope.launch {
            delay(seconds * 1_000L)
            stop("timeout", Notice(message))
        }
    }

    private fun stop(reason: String, lost: Notice) {
        val text = transcript.trim()
        val completion = completion
        cancel(reason)
        if (text.isEmpty()) {
            notice = lost
            return
        }
        OxLog.info("SpeechInput.kept", "reason" to reason, "chars" to text.length)
        completion?.invoke(Outcome.Interrupted(text))
    }

    private companion object {
        const val TAP_MS = 350L
        const val CAPTURE_TAIL_MS = 250L
    }
}

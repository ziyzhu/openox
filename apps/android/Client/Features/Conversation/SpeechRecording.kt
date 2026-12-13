package ai.openox.ox.client.features.conversation

import ai.openox.ox.R
import ai.openox.ox.diagnostics.OxLog
import ai.openox.ox.platform.AppAudioSession
import ai.openox.ox.platform.models.AppLocale
import android.Manifest
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import android.os.Bundle
import android.speech.RecognitionListener
import android.speech.RecognizerIntent
import android.speech.SpeechRecognizer
import androidx.core.content.ContextCompat
import java.util.Locale
import java.util.UUID
import kotlin.math.max
import kotlin.math.min
import kotlinx.coroutines.CompletableDeferred

/** On-device dictation with live partial transcripts and input level, as iOS OnDeviceSpeechRecording over SpeechAnalyzer. */
class OnDeviceSpeechRecording(private val context: Context) {
    private val audioSessionID = UUID.randomUUID()
    private var recognizer: SpeechRecognizer? = null
    private var final: CompletableDeferred<String>? = null
    private var transcript = ""
    private var audioSessionActive = false

    /** Asks for the microphone when needed; returns true when the user was prompted, so the caller doesn't start recording yet. */
    suspend fun prepare(requestPermission: suspend () -> Boolean): Boolean {
        var prompted = false
        if (ContextCompat.checkSelfPermission(context, Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) {
            prompted = true
            if (!requestPermission()) throw SpeechInputError.MicrophonePermission
        }
        if (!SpeechRecognizer.isRecognitionAvailable(context)) throw SpeechInputError.UnsupportedLanguage
        return prompted
    }

    fun start(locale: Locale, onTranscript: (String) -> Unit, onLevel: (Float) -> Unit, onFailure: (SpeechInputError) -> Unit) {
        val onDevice = Build.VERSION.SDK_INT >= 31 && SpeechRecognizer.isOnDeviceRecognitionAvailable(context)
        val created = if (onDevice) SpeechRecognizer.createOnDeviceSpeechRecognizer(context) else SpeechRecognizer.createSpeechRecognizer(context)
        recognizer = created
        final = CompletableDeferred()
        transcript = ""
        audioSessionActive = AppAudioSession.activateRecording(context, audioSessionID)
        created.setRecognitionListener(object : RecognitionListener {
            override fun onReadyForSpeech(params: Bundle?) = OxLog.info("SpeechInput.capture", "state" to "started", "onDevice" to onDevice)
            override fun onBeginningOfSpeech() = Unit
            override fun onRmsChanged(rmsdB: Float) = onLevel(min(1f, max(0f, (rmsdB + 2f) / 12f)))
            override fun onBufferReceived(buffer: ByteArray?) = Unit
            override fun onEndOfSpeech() = Unit
            override fun onEvent(eventType: Int, params: Bundle?) = Unit

            override fun onPartialResults(partialResults: Bundle?) {
                val text = partialResults?.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION)?.firstOrNull() ?: return
                onTranscript(join(text))
            }

            override fun onResults(results: Bundle?) {
                val text = results?.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION)?.firstOrNull().orEmpty()
                transcript = join(text)
                onTranscript(transcript)
                final?.complete(transcript)
            }

            override fun onError(error: Int) {
                OxLog.error("SpeechInput.start", "state" to "failed", "code" to error)
                if (error == SpeechRecognizer.ERROR_NO_MATCH || error == SpeechRecognizer.ERROR_SPEECH_TIMEOUT) {
                    final?.complete(transcript)
                    return
                }
                val failure = when (error) {
                    SpeechRecognizer.ERROR_INSUFFICIENT_PERMISSIONS -> SpeechInputError.MicrophonePermission
                    SpeechRecognizer.ERROR_AUDIO -> SpeechInputError.MicrophoneUnavailable
                    SpeechRecognizer.ERROR_LANGUAGE_NOT_SUPPORTED, SpeechRecognizer.ERROR_LANGUAGE_UNAVAILABLE -> SpeechInputError.UnsupportedLanguage
                    else -> SpeechInputError.Unavailable
                }
                if (final?.isActive == true) {
                    final?.completeExceptionally(failure)
                    onFailure(failure)
                }
            }
        })
        created.startListening(Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH)
            .putExtra(RecognizerIntent.EXTRA_LANGUAGE_MODEL, RecognizerIntent.LANGUAGE_MODEL_FREE_FORM)
            .putExtra(RecognizerIntent.EXTRA_LANGUAGE, locale.toLanguageTag())
            .putExtra(RecognizerIntent.EXTRA_PARTIAL_RESULTS, true)
            .putExtra(RecognizerIntent.EXTRA_PREFER_OFFLINE, true)
            .putExtra(RecognizerIntent.EXTRA_SPEECH_INPUT_COMPLETE_SILENCE_LENGTH_MILLIS, 300_000L)
            .putExtra(RecognizerIntent.EXTRA_SPEECH_INPUT_POSSIBLY_COMPLETE_SILENCE_LENGTH_MILLIS, 300_000L))
    }

    suspend fun finish(): String {
        recognizer?.stopListening()
        val text = (final ?: throw SpeechInputError.Unavailable).await().trim()
        stopCapture()
        return text
    }

    fun cancel() {
        recognizer?.cancel()
        final?.cancel()
        stopCapture()
    }

    private fun stopCapture() {
        recognizer?.destroy()
        recognizer = null
        if (audioSessionActive) {
            audioSessionActive = false
            AppAudioSession.deactivate(context, audioSessionID, "speechCaptureStopped")
        }
    }

    private fun join(segment: String): String = segment.trim()
}

/** The dictation language: the app language unless chosen separately, as iOS SpeechLanguage. */
object SpeechLanguage {
    const val STORAGE_KEY = "speech.language"

    fun locale(context: Context): Locale {
        val stored = context.getSharedPreferences("settings", Context.MODE_PRIVATE).getString(STORAGE_KEY, null)
        return stored?.takeIf { it.isNotEmpty() }?.let(Locale::forLanguageTag) ?: AppLocale.get(context).locale
    }
}

/** Why voice input couldn't run, as iOS SpeechInputError. */
sealed class SpeechInputError(val text: Int) : Exception() {
    data object MicrophonePermission : SpeechInputError(R.string.speech_microphone_permission) {
        private fun readResolve(): Any = MicrophonePermission
    }
    data object UnsupportedLanguage : SpeechInputError(R.string.speech_unsupported_language) {
        private fun readResolve(): Any = UnsupportedLanguage
    }
    data object MicrophoneUnavailable : SpeechInputError(R.string.speech_microphone_unavailable) {
        private fun readResolve(): Any = MicrophoneUnavailable
    }
    data object Unavailable : SpeechInputError(R.string.speech_unavailable) {
        private fun readResolve(): Any = Unavailable
    }
}

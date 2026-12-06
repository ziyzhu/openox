package ai.openox.ox.platform

import ai.openox.ox.diagnostics.OxLog
import android.content.Context
import android.media.AudioAttributes
import android.media.AudioFocusRequest
import android.media.AudioManager
import java.util.UUID

/**
 * Exclusive audio focus while Ox records speech, owned by one capture at a time, as iOS AppAudioSession: other apps
 * pause during dictation and resume after.
 */
object AppAudioSession {
    private var owner: UUID? = null
    private var request: AudioFocusRequest? = null

    @Synchronized
    fun activateRecording(context: Context, owner: UUID): Boolean {
        val manager = context.getSystemService(AudioManager::class.java) ?: return false
        val focus = AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN_TRANSIENT_EXCLUSIVE)
            .setAudioAttributes(AudioAttributes.Builder().setUsage(AudioAttributes.USAGE_ASSISTANT).setContentType(AudioAttributes.CONTENT_TYPE_SPEECH).build())
            .build()
        val granted = manager.requestAudioFocus(focus) == AudioManager.AUDIOFOCUS_REQUEST_GRANTED
        if (granted) {
            request?.let(manager::abandonAudioFocusRequest)
            request = focus
            this.owner = owner
        }
        OxLog.info("audioSession.activate", "owner" to owner, "granted" to granted)
        return granted
    }

    @Synchronized
    fun deactivate(context: Context, owner: UUID, reason: String) {
        if (this.owner != owner) return
        val started = System.nanoTime()
        request?.let { context.getSystemService(AudioManager::class.java)?.abandonAudioFocusRequest(it) }
        request = null
        this.owner = null
        OxLog.info("audioSession.deactivated", "owner" to owner, "reason" to reason, "durationMs" to (System.nanoTime() - started) / 1_000_000)
    }
}

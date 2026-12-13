package ai.openox.ox.runtime.files

import ai.openox.ox.diagnostics.OxLog
import android.content.Context
import android.net.Uri
import androidx.media3.common.MediaItem
import androidx.media3.common.MimeTypes
import androidx.media3.common.util.UnstableApi
import androidx.media3.effect.Presentation
import androidx.media3.transformer.Composition
import androidx.media3.transformer.EditedMediaItem
import androidx.media3.transformer.Effects
import androidx.media3.transformer.ExportException
import androidx.media3.transformer.ExportResult
import androidx.media3.transformer.Transformer
import java.io.File
import kotlin.coroutines.resume
import kotlin.coroutines.resumeWithException
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.withContext

class TransmittedFile(val url: File, val name: String, val source: Source) {
    sealed interface Source {
        data object Original : Source
        data class Compressed(val directory: File) : Source
    }
    fun discard() { (source as? Source.Compressed)?.let { FileStaging.cleanup(it.directory, "video-transmission") } }
}

@androidx.annotation.OptIn(UnstableApi::class)
object VideoTransmission {
    fun isMovie(name: String): Boolean =
        android.webkit.MimeTypeMap.getSingleton().getMimeTypeFromExtension(name.substringAfterLast('.', "").lowercase())?.startsWith("video/") == true

    suspend fun prepare(context: Context, url: File, name: String): TransmittedFile {
        val original = TransmittedFile(url, name, TransmittedFile.Source.Original)
        if (!isMovie(url.name)) return original
        val started = System.nanoTime()
        var directory: File? = null
        try {
            val staging = FileStaging.createDirectory(context.cacheDir, "video-transmission").also { directory = it }
            val output = File(staging, File(name).nameWithoutExtension + ".mp4")
            withContext(Dispatchers.Main.immediate) {
                suspendCancellableCoroutine { continuation ->
                    val transformer = Transformer.Builder(context).setVideoMimeType(MimeTypes.VIDEO_H264).addListener(object : Transformer.Listener {
                        override fun onCompleted(composition: Composition, exportResult: ExportResult) { if (continuation.isActive) continuation.resume(Unit) }
                        override fun onError(composition: Composition, exportResult: ExportResult, exportException: ExportException) { if (continuation.isActive) continuation.resumeWithException(exportException) }
                    }).build()
                    continuation.invokeOnCancellation { android.os.Handler(android.os.Looper.getMainLooper()).post { transformer.cancel() } }
                    val item = EditedMediaItem.Builder(MediaItem.fromUri(Uri.fromFile(url))).setEffects(Effects(emptyList(), listOf(Presentation.createForWidthAndHeight(1280, 720, Presentation.LAYOUT_SCALE_TO_FIT)))).build()
                    transformer.start(item, output.absolutePath)
                }
            }
            val before = url.length()
            val after = output.length()
            val compressed = after in 1 until before
            OxLog.info(if (compressed) "VideoTransmission.compressed" else "VideoTransmission.original", "bytes" to before, "compressedBytes" to after, "durationMs" to (System.nanoTime() - started) / 1_000_000)
            if (compressed) return TransmittedFile(output, output.name, TransmittedFile.Source.Compressed(staging))
            FileStaging.cleanup(staging, "video-transmission")
        } catch (error: CancellationException) {
            directory?.let { FileStaging.cleanup(it, "video-transmission") }
            throw error
        } catch (error: Exception) {
            OxLog.error("VideoTransmission.failed", error)
            directory?.let { FileStaging.cleanup(it, "video-transmission") }
        }
        return original
    }
}

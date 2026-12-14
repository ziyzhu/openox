package ai.openox.ox.android

import ai.openox.ox.runtime.files.readLimitedBytes
import ai.openox.ox.R
import ai.openox.ox.client.ui.ToastState
import ai.openox.ox.diagnostics.OxLog
import ai.openox.ox.runtime.services.string
import android.content.ActivityNotFoundException
import android.content.ClipData
import android.content.Context
import android.content.Intent
import android.graphics.Bitmap
import android.net.Uri
import android.provider.OpenableColumns
import android.webkit.MimeTypeMap
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.PickVisualMediaRequest
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.platform.ClipEntry
import androidx.compose.ui.platform.Clipboard
import androidx.compose.ui.platform.LocalClipboard
import androidx.compose.ui.platform.LocalContext
import androidx.core.content.FileProvider
import java.io.ByteArrayOutputStream
import java.io.File
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

class Platform(
    private val context: Context,
    private val clipboard: Clipboard,
    private val scope: CoroutineScope,
    private val toasts: ToastState,
) {
    var onAttachments: (List<Pair<String, ByteArray>>) -> Unit = {}
    internal var launchPhotos: () -> Unit = {}
    internal var launchFiles: () -> Unit = {}
    internal var launchCamera: () -> Unit = {}
    internal var launchMicrophonePermission: () -> Unit = {}
    private var microphoneGrant: kotlinx.coroutines.CompletableDeferred<Boolean>? = null

    val speechAvailable: Boolean by lazy { android.speech.SpeechRecognizer.isRecognitionAvailable(context) }

    fun string(id: Int): String = context.getString(id)

    fun toast(message: String) {
        scope.launch { toasts.show(message, error = false) }
    }

    fun error(message: String) {
        scope.launch { toasts.show(message, error = true) }
    }

    fun copy(text: String) {
        scope.launch { clipboard.setClipEntry(ClipEntry(ClipData.newPlainText("Ox", text))) }
    }

    fun shareText(text: String) {
        val send = Intent(Intent.ACTION_SEND).setType("text/plain").putExtra(Intent.EXTRA_TEXT, text)
        start(Intent.createChooser(send, null))
    }

    fun shareLogs() {
        scope.launch {
            val file = withContext(Dispatchers.IO) { OxLog.export() }
            if (file == null) {
                toast(string(R.string.app_logs_empty))
                return@launch
            }
            val uri = FileProvider.getUriForFile(context, "${context.packageName}.files", file)
            val send = Intent(Intent.ACTION_SEND).setType("text/plain").putExtra(Intent.EXTRA_STREAM, uri).addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
            start(Intent.createChooser(send, null))
        }
    }

    fun pickPhotos() = launchPhotos()

    fun pickFiles() = launchFiles()

    fun takePhoto() = launchCamera()

    /** Asks for the microphone, as iOS AVAudioApplication.requestRecordPermission. */
    suspend fun requestMicrophone(): Boolean {
        val grant = kotlinx.coroutines.CompletableDeferred<Boolean>().also { microphoneGrant = it }
        launchMicrophonePermission()
        return grant.await()
    }

    internal fun microphoneAnswered(granted: Boolean) {
        OxLog.info("speech.microphonePermission", "granted" to granted)
        microphoneGrant?.complete(granted)
        microphoneGrant = null
    }

    fun openFile(name: String, bytes: ByteArray) {
        scope.launch {
            val file = withContext(Dispatchers.IO) {
                File(context.cacheDir, "shared").apply { mkdirs() }.resolve(name.replace('/', '_')).apply { writeBytes(bytes) }
            }
            val uri = FileProvider.getUriForFile(context, "${context.packageName}.files", file)
            val type = MimeTypeMap.getSingleton().getMimeTypeFromExtension(file.extension.lowercase()) ?: "application/octet-stream"
            OxLog.info("file.open", "name" to name, "bytes" to bytes.size, "type" to type)
            start(Intent.createChooser(Intent(Intent.ACTION_VIEW).setDataAndType(uri, type).addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION), name))
        }
    }

    fun shareFile(file: File) {
        val uri = FileProvider.getUriForFile(context, "${context.packageName}.files", file)
        val type = when (file.extension.lowercase()) {
            "conversation" -> "application/x-ox-conversation"
            "service" -> "application/x-ox-service"
            "skill" -> "application/x-ox-skill"
            else -> "application/octet-stream"
        }
        start(Intent.createChooser(Intent(Intent.ACTION_SEND).setType(type).putExtra(Intent.EXTRA_STREAM, uri).addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION), file.name))
    }

    fun shareFile(name: String, bytes: ByteArray) {
        scope.launch {
            val file = withContext(Dispatchers.IO) {
                File(context.cacheDir, "shared").apply { mkdirs() }.resolve(name.replace('/', '_')).apply { writeBytes(bytes) }
            }
            val uri = FileProvider.getUriForFile(context, "${context.packageName}.files", file)
            val type = MimeTypeMap.getSingleton().getMimeTypeFromExtension(file.extension.lowercase()) ?: "application/octet-stream"
            OxLog.info("file.share", "name" to name, "bytes" to bytes.size, "type" to type)
            start(Intent.createChooser(Intent(Intent.ACTION_SEND).setType(type).putExtra(Intent.EXTRA_STREAM, uri).addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION), name))
        }
    }

    fun import(uris: List<Uri>) {
        if (uris.isEmpty()) return
        scope.launch {
            val files = withContext(Dispatchers.IO) {
                uris.mapNotNull { uri ->
                    runCatching {
                        val name = displayName(uri)
                        val bytes = if (ai.openox.ox.runtime.files.VideoTransmission.isMovie(name)) {
                            val staging = ai.openox.ox.runtime.files.FileStaging.createDirectory(context.cacheDir, "video-import")
                            try {
                                val source = File(staging, File(name).name)
                                context.contentResolver.openInputStream(uri)?.use { input -> source.outputStream().use { input.copyTo(it) } } ?: return@runCatching null
                                val transmitted = ai.openox.ox.runtime.files.VideoTransmission.prepare(context, source, name)
                                try {
                                    if (transmitted.url.length() > MAX_UPLOAD) return@runCatching null
                                    return@runCatching transmitted.name to transmitted.url.readBytes()
                                } finally { transmitted.discard() }
                            } finally { ai.openox.ox.runtime.files.FileStaging.cleanup(staging, "video-import") }
                        } else context.contentResolver.openInputStream(uri)?.use { it.readLimitedBytes(MAX_UPLOAD) } ?: return@runCatching null
                        if (bytes.size > MAX_UPLOAD) null else name to bytes
                    }.onFailure { OxLog.warning("attachments.read.failed", it) }.getOrNull()
                }
            }
            if (files.size < uris.size) error(context.getString(R.string.attachment_skipped))
            OxLog.info("attachments.import", "count" to files.size, "skipped" to uris.size - files.size)
            onAttachments(files)
        }
    }

    internal fun importPhoto(bitmap: Bitmap?) {
        bitmap ?: return
        scope.launch {
            val bytes = withContext(Dispatchers.Default) {
                ByteArrayOutputStream().also { bitmap.compress(Bitmap.CompressFormat.JPEG, 90, it) }.toByteArray()
            }
            onAttachments(listOf("Photo ${System.currentTimeMillis() / 1000}.jpg" to bytes))
        }
    }

    private fun displayName(uri: Uri): String =
        context.contentResolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME), null, null, null)?.use { cursor ->
            if (cursor.moveToFirst()) cursor.getString(0) else null
        } ?: uri.lastPathSegment ?: "file"

    private fun start(intent: Intent) {
        try {
            context.startActivity(intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
        } catch (_: ActivityNotFoundException) {
            toast(context.getString(R.string.no_app))
        }
    }

    private companion object {
        const val MAX_UPLOAD = 20 * 1024 * 1024
    }
}

@Composable
fun rememberPlatform(toasts: ToastState): Platform {
    val context = LocalContext.current
    val clipboard = LocalClipboard.current
    val scope = rememberCoroutineScope()
    val platform = remember(context) { Platform(context, clipboard, scope, toasts) }
    val photos = rememberLauncherForActivityResult(ActivityResultContracts.PickMultipleVisualMedia(10)) { platform.import(it) }
    val files = rememberLauncherForActivityResult(ActivityResultContracts.OpenMultipleDocuments()) { platform.import(it) }
    val camera = rememberLauncherForActivityResult(ActivityResultContracts.TakePicturePreview()) { platform.importPhoto(it) }
    val microphone = rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission(), platform::microphoneAnswered)
    platform.launchPhotos = { photos.launch(PickVisualMediaRequest(ActivityResultContracts.PickVisualMedia.ImageAndVideo)) }
    platform.launchFiles = { files.launch(arrayOf("*/*")) }
    platform.launchCamera = { camera.launch(null) }
    platform.launchMicrophonePermission = { microphone.launch(android.Manifest.permission.RECORD_AUDIO) }
    return platform
}

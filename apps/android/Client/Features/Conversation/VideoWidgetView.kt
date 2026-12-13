package ai.openox.ox.client.features.conversation

import ai.openox.ox.R
import ai.openox.ox.client.ui.LocalOxColors
import ai.openox.ox.client.ui.OxSpacing
import ai.openox.ox.diagnostics.OxLog
import android.graphics.Bitmap
import android.media.MediaMetadataRetriever
import android.net.Uri
import android.widget.MediaController
import android.widget.VideoView
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.aspectRatio
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.PlayArrow
import androidx.compose.material.icons.outlined.WarningAmber
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp
import androidx.compose.ui.viewinterop.AndroidView
import androidx.core.net.toUri
import java.io.File
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import ai.openox.ox.runtime.conversations.WidgetMediaSource

/** A 4:3 video from a conversation file or URL with a poster frame, playing inline on tap, as iOS VideoWidgetView. */
@Composable
fun VideoWidgetView(source: WidgetMediaSource, modifier: Modifier = Modifier) {
    val context = LocalContext.current
    val resolver = LocalConversationFileResolver.current
    var asset by remember(source) { mutableStateOf<Uri?>(null) }
    var thumbnail by remember(source) { mutableStateOf<Bitmap?>(null) }
    var failed by remember(source) { mutableStateOf(false) }
    var playing by remember(source) { mutableStateOf(false) }
    LaunchedEffect(source) {
        try {
            val uri = when (source) {
                is WidgetMediaSource.Remote -> source.url.toUri()
                is WidgetMediaSource.Artifact -> {
                    val data = (resolver ?: throw IllegalStateException("No conversation")).read(source.file)
                    withContext(Dispatchers.IO) {
                        File(context.cacheDir, "videos").apply { mkdirs() }.resolve(source.file.name.replace('/', '_')).apply { writeBytes(data) }.toUri()
                    }
                }
            }
            asset = uri
            thumbnail = withContext(Dispatchers.IO) {
                runCatching {
                    MediaMetadataRetriever().run {
                        try {
                            if (uri.scheme == "file") setDataSource(uri.path) else setDataSource(uri.toString(), emptyMap())
                            getScaledFrameAtTime(0, MediaMetadataRetriever.OPTION_CLOSEST_SYNC, 600, 450)
                        } finally {
                            release()
                        }
                    }
                }.getOrNull()
            }
            OxLog.info("VideoWidgetView.load", "state" to "ready")
        } catch (error: CancellationException) {
            throw error
        } catch (error: Exception) {
            failed = true
            OxLog.error("VideoWidgetView.load", "state" to "failed", "message" to error.message)
        }
    }
    val shape = RoundedCornerShape(12.dp)
    Box(
        modifier.fillMaxWidth().aspectRatio(4f / 3f).clip(shape).background(MaterialTheme.colorScheme.background).border(1.dp, LocalOxColors.current.outline, shape),
        contentAlignment = Alignment.Center,
    ) {
        val uri = asset
        when {
            failed -> Column(horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.spacedBy(OxSpacing.xs)) {
                Icon(Icons.Outlined.WarningAmber, null, tint = LocalOxColors.current.muted)
                Text(stringResource(R.string.video_failed), style = MaterialTheme.typography.bodyMedium, color = LocalOxColors.current.muted)
            }
            playing && uri != null -> InlineVideoPlayer(uri) {
                failed = true
                playing = false
            }
            else -> {
                val label = stringResource(R.string.video_play)
                Box(
                    Modifier.fillMaxSize().clickable(enabled = uri != null) {
                        playing = true
                        OxLog.info("VideoWidgetView.play")
                    }.semantics { contentDescription = label }.testTag("conversation.message.video.play"),
                    contentAlignment = Alignment.Center,
                ) {
                    thumbnail?.let { Image(it.asImageBitmap(), null, contentScale = ContentScale.Crop, modifier = Modifier.fillMaxSize()) }
                    Box(Modifier.background(Color.Black.copy(alpha = 0.5f), CircleShape).padding(20.dp)) {
                        Icon(Icons.Filled.PlayArrow, null, tint = Color.White, modifier = Modifier.size(32.dp))
                    }
                }
            }
        }
    }
}

@Composable
private fun InlineVideoPlayer(uri: Uri, onFailure: () -> Unit) {
    var view by remember { mutableStateOf<VideoView?>(null) }
    DisposableEffect(Unit) { onDispose { view?.stopPlayback() } }
    AndroidView(
        factory = { context ->
            VideoView(context).apply {
                setMediaController(MediaController(context).also { it.setAnchorView(this) })
                setOnErrorListener { _, what, extra ->
                    OxLog.error("VideoWidgetView.playback", "what" to what, "extra" to extra)
                    onFailure()
                    true
                }
                setVideoURI(uri)
                start()
                view = this
            }
        },
        modifier = Modifier.fillMaxSize(),
    )
}

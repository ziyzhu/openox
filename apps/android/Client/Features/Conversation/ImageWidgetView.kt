package ai.openox.ox.client.features.conversation

import ai.openox.ox.R
import ai.openox.ox.client.ui.LocalOxColors
import ai.openox.ox.client.ui.OxSpacing
import ai.openox.ox.client.ui.pressable
import ai.openox.ox.diagnostics.LogPrivacy
import ai.openox.ox.diagnostics.OxLog
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.foundation.gestures.rememberTransformableState
import androidx.compose.foundation.gestures.transformable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.aspectRatio
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Close
import androidx.compose.material.icons.outlined.Image
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import ai.openox.ox.client.ui.GlassCircleButton
import java.util.concurrent.TimeUnit
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import okhttp3.OkHttpClient
import okhttp3.Request
import ai.openox.ox.runtime.conversations.WidgetMediaSource

/** An image from a conversation file or an https URL, shown inline and opened full screen with zoom, as iOS ImageWidgetView. */
@Composable
fun ImageWidgetView(source: WidgetMediaSource, modifier: Modifier = Modifier, layout: ImageWidgetView.Layout = ImageWidgetView.Layout.Fit) {
    val resolver = LocalConversationFileResolver.current
    var state by remember(source) { mutableStateOf<ImageWidgetView.LoadState>(ImageWidgetView.LoadState.Loading) }
    var retry by remember(source) { mutableIntStateOf(0) }
    var preview by remember { mutableStateOf<ImageBitmap?>(null) }
    LaunchedEffect(source, retry) {
        state = ImageWidgetView.LoadState.Loading
        val kind = if (source is WidgetMediaSource.Artifact) "file" else "remote"
        state = try {
            val data = ImageWidgetView.data(source, resolver)
            val bitmap = withContext(Dispatchers.Default) { BitmapFactory.decodeByteArray(data, 0, data.size) } ?: throw IllegalArgumentException("Unsupported image")
            OxLog.info("ImageWidgetView.load", "state" to "ready", "source" to kind, "bytes" to data.size)
            ImageWidgetView.LoadState.Ready(bitmap)
        } catch (error: CancellationException) {
            throw error
        } catch (error: Exception) {
            OxLog.error("ImageWidgetView.load", "state" to "failed", "source" to kind, "error" to LogPrivacy.text(error.message.orEmpty()))
            ImageWidgetView.LoadState.Failed
        }
    }
    val openTag = when (source) {
        is WidgetMediaSource.Artifact -> "conversation.message.file.${source.file.name}"
        is WidgetMediaSource.Remote -> "conversation.message.image.open"
    }
    Box(modifier.fillMaxWidth(), contentAlignment = Alignment.CenterStart) {
        when (val current = state) {
            ImageWidgetView.LoadState.Loading -> ImageLoadingPlaceholder(layout)
            is ImageWidgetView.LoadState.Ready -> {
                val image = remember(current.bitmap) { current.bitmap.asImageBitmap() }
                val shape = RoundedCornerShape(12.dp)
                val open = Modifier.clip(shape).pressable({ preview = image }, enabled = true).testTag(openTag)
                when (layout) {
                    ImageWidgetView.Layout.Fit -> {
                        val ratio = current.bitmap.width.toFloat() / maxOf(current.bitmap.height, 1)
                        Image(image, stringResource(R.string.image_open), contentScale = ContentScale.Fit,
                            modifier = open.widthIn(max = 320.dp * ratio).aspectRatio(ratio))
                    }
                    ImageWidgetView.Layout.Tile -> Image(image, stringResource(R.string.image_open), contentScale = ContentScale.Crop,
                        modifier = open.fillMaxWidth().aspectRatio(1f))
                }
            }
            ImageWidgetView.LoadState.Failed -> Column(
                modifier = Modifier.placeholderFrame(layout).placeholderCard().pressable({ retry += 1 }, enabled = true).testTag("conversation.message.image.retry"),
                horizontalAlignment = Alignment.CenterHorizontally,
                verticalArrangement = Arrangement.spacedBy(OxSpacing.xs, Alignment.CenterVertically),
            ) {
                Icon(Icons.Outlined.Image, null, tint = LocalOxColors.current.muted)
                Text(stringResource(R.string.image_failed), style = MaterialTheme.typography.bodyMedium, color = LocalOxColors.current.muted)
                Text(stringResource(R.string.host_retry), style = MaterialTheme.typography.bodyMedium, color = LocalOxColors.current.muted)
            }
        }
    }
    preview?.let { image -> ZoomableImageScreen(image, "conversation.message.image.close") { preview = null } }
}

object ImageWidgetView {
    enum class Layout { Fit, Tile }

    sealed interface LoadState {
        data object Loading : LoadState
        data class Ready(val bitmap: Bitmap) : LoadState
        data object Failed : LoadState
    }

    private val http by lazy { OkHttpClient.Builder().callTimeout(30, TimeUnit.SECONDS).build() }

    suspend fun data(source: WidgetMediaSource, resolver: ConversationFileResolver?): ByteArray = when (source) {
        is WidgetMediaSource.Artifact -> (resolver ?: throw IllegalStateException("No conversation")).read(source.file)
        is WidgetMediaSource.Remote -> withContext(Dispatchers.IO) {
            if (!source.url.startsWith("https://")) throw IllegalArgumentException("Only https images load")
            http.newCall(Request.Builder().url(source.url).build()).execute().use { response ->
                if (!response.isSuccessful || response.request.url.scheme != "https") throw IllegalStateException("HTTP ${response.code}")
                response.body.bytes()
            }
        }
    }
}

/** The loader shown where an image will appear, as iOS ImageLoadingPlaceholder. */
@Composable
fun ImageLoadingPlaceholder(layout: ImageWidgetView.Layout = ImageWidgetView.Layout.Fit) {
    Box(Modifier.placeholderFrame(layout).placeholderCard(), contentAlignment = Alignment.Center) {
        CircularProgressIndicator(Modifier.size(16.dp), strokeWidth = 2.dp, color = LocalOxColors.current.muted)
    }
}

@Composable
private fun Modifier.placeholderFrame(layout: ImageWidgetView.Layout): Modifier = when (layout) {
    ImageWidgetView.Layout.Fit -> fillMaxWidth().height(160.dp)
    ImageWidgetView.Layout.Tile -> fillMaxWidth().aspectRatio(1f)
}

@Composable
private fun Modifier.placeholderCard(): Modifier {
    val shape = RoundedCornerShape(12.dp)
    return clip(shape).background(MaterialTheme.colorScheme.surface, shape).border(1.dp, LocalOxColors.current.outline, shape)
}

/** A full-screen image with pinch and double-tap zoom, as iOS FileScreen with ZoomableImageView. */
@Composable
internal fun ZoomableImageScreen(image: ImageBitmap, dismissTag: String, actions: @Composable () -> Unit = {}, onDismiss: () -> Unit) {
    Dialog(onDismissRequest = onDismiss, properties = DialogProperties(usePlatformDefaultWidth = false)) {
        var scale by remember { mutableFloatStateOf(1f) }
        var offset by remember { mutableStateOf(Offset.Zero) }
        val transform = rememberTransformableState { _, zoom, pan, _ ->
            scale = (scale * zoom).coerceIn(1f, 6f)
            offset = if (scale == 1f) Offset.Zero else offset + pan
        }
        Box(Modifier.fillMaxSize().background(MaterialTheme.colorScheme.background)) {
            Image(
                image, null, contentScale = ContentScale.Fit,
                modifier = Modifier.fillMaxSize()
                    .pointerInput(Unit) {
                        detectTapGestures(onDoubleTap = {
                            scale = if (scale > 1f) 1f else 2.5f
                            offset = Offset.Zero
                        })
                    }
                    .transformable(transform)
                    .graphicsLayer {
                        scaleX = scale
                        scaleY = scale
                        translationX = offset.x
                        translationY = offset.y
                    },
            )
            Box(Modifier.statusBarsPadding().padding(OxSpacing.lg).align(Alignment.TopStart)) {
                GlassCircleButton(Icons.Filled.Close, stringResource(R.string.close), dismissTag, onClick = onDismiss)
            }
            Box(Modifier.statusBarsPadding().padding(OxSpacing.lg).align(Alignment.TopEnd)) { actions() }
        }
    }
}

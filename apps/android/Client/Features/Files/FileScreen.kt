package ai.openox.ox.client.features.files

import ai.openox.ox.R
import ai.openox.ox.client.features.conversation.FileRef
import ai.openox.ox.client.ui.ContentLoadingView
import ai.openox.ox.client.ui.GlassCircleButton
import ai.openox.ox.client.ui.LocalOxColors
import ai.openox.ox.client.ui.OxSpacing
import ai.openox.ox.diagnostics.OxLog
import ai.openox.ox.runtime.files.FileItem
import android.content.Context
import android.graphics.BitmapFactory
import android.graphics.Color
import android.graphics.pdf.PdfRenderer
import android.os.ParcelFileDescriptor
import androidx.compose.animation.core.Spring
import androidx.compose.animation.core.animate
import androidx.compose.animation.core.spring
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.foundation.gestures.rememberTransformableState
import androidx.compose.foundation.gestures.transformable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.aspectRatio
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.outlined.InsertDriveFile
import androidx.compose.material.icons.filled.Close
import androidx.compose.material.icons.outlined.FolderOff
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import java.io.File
import kotlin.time.TimeSource
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import androidx.core.graphics.createBitmap

data class FileZoomPreview(val file: FileRef, val sourceID: String) {
    val id: String get() = sourceID
}

class FileActions(val open: (String, ByteArray) -> Unit, val share: (String, ByteArray) -> Unit)

@Composable
fun FileScreen(
    onDismiss: () -> Unit,
    dismissIdentifier: String,
    title: String,
    actions: @Composable () -> Unit = {},
    content: @Composable (PaddingValues) -> Unit,
) {
    Dialog(onDismissRequest = onDismiss, properties = DialogProperties(usePlatformDefaultWidth = false, decorFitsSystemWindows = false)) {
        Box(Modifier.fillMaxSize().background(LocalOxColors.current.conversationSurface)) {
            content(PaddingValues(top = OxSpacing.touch + OxSpacing.lg))
            Row(
                Modifier.fillMaxWidth().statusBarsPadding().padding(horizontal = OxSpacing.md, vertical = OxSpacing.sm),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(OxSpacing.sm),
            ) {
                GlassCircleButton(Icons.Filled.Close, stringResource(R.string.close_file), dismissIdentifier, onClick = onDismiss)
                Text(title, style = MaterialTheme.typography.titleSmall, maxLines = 1, overflow = TextOverflow.MiddleEllipsis, textAlign = TextAlign.Center, modifier = Modifier.weight(1f))
                Box(Modifier.size(OxSpacing.touch)) { actions() }
            }
        }
    }
}

@Composable
fun FileNavigationPage(preview: FileZoomPreview, source: FilePreviewSource, actions: FileActions, onDismiss: () -> Unit) {
    FileScreen(onDismiss, "files.close.${preview.file.id}", preview.file.name, actions = { FileShareToolbarButton(source, actions.share) }) { insets ->
        Box(Modifier.fillMaxSize().statusBarsPadding()) {
            if (preview.file.kind == FileItem.Kind.Html) HTMLFileView(source, insets) else MarkdownFileView(source, insets)
        }
    }
}

@Composable
fun FileZoomPreviewScreen(preview: FileZoomPreview, source: FilePreviewSource, actions: FileActions, onDismiss: () -> Unit) {
    val file = preview.file
    val context = LocalContext.current
    val widthPx = with(LocalDensity.current) { 800.dp.roundToPx() }
    var state by remember(file) { mutableStateOf<FilePreviewState>(FilePreviewState.Loading) }
    LaunchedEffect(file) {
        OxLog.info("FileZoomPreviewScreen.load", "filename" to file.name, "kind" to file.kind.name)
        val started = TimeSource.Monotonic.markNow()
        state = try {
            loadFile(context, file, source, widthPx)
        } catch (error: CancellationException) {
            throw error
        } catch (error: Exception) {
            OxLog.error("FileZoomPreviewScreen.read", error, "file" to file.name)
            FilePreviewState.Unavailable
        }
        OxLog.info("FileZoomPreviewScreen.ready", "filename" to file.name, "kind" to file.kind.name, "success" to (state != FilePreviewState.Unavailable), "elapsed" to started.elapsedNow())
    }
    FileScreen(onDismiss, "files.close.${file.id}", file.name, actions = { FileShareToolbarButton(source, actions.share) }) { insets ->
        Box(Modifier.fillMaxSize().statusBarsPadding().padding(insets), contentAlignment = Alignment.Center) {
            when (val current = state) {
                FilePreviewState.Loading -> ContentLoadingView(stringResource(R.string.loading_file), Modifier.testTag("files.preview.loading"))
                FilePreviewState.Unavailable -> FileUnavailable(file.name)
                is FilePreviewState.Image -> ZoomableImageView(current.image, file.name)
                is FilePreviewState.Pdf -> ZoomablePDFView(current.pages, file.name)
                is FilePreviewState.Text -> TextPreview(current.text, file.name)
                is FilePreviewState.Snapshot -> OpenFileButton(file.name) { actions.open(file.name, current.data) }
            }
        }
    }
}

private sealed interface FilePreviewState {
    data object Loading : FilePreviewState
    data object Unavailable : FilePreviewState
    class Image(val image: ImageBitmap) : FilePreviewState
    class Pdf(val pages: List<ImageBitmap>) : FilePreviewState
    class Text(val text: String) : FilePreviewState
    class Snapshot(val data: ByteArray) : FilePreviewState
}

private suspend fun loadFile(context: Context, file: FileRef, source: FilePreviewSource, widthPx: Int): FilePreviewState = when {
    file.isSVG -> FilePreviewState.Image(WebSnapshot.image(context, source.read(), widthPx).asImageBitmap())
    file.kind == FileItem.Kind.Image -> {
        val data = source.read()
        withContext(Dispatchers.Default) { BitmapFactory.decodeByteArray(data, 0, data.size) }?.let { FilePreviewState.Image(it.asImageBitmap()) } ?: FilePreviewState.Unavailable
    }
    file.kind == FileItem.Kind.Pdf -> pdfPages(context, source.read(), widthPx)?.let(FilePreviewState::Pdf) ?: FilePreviewState.Unavailable
    file.kind == FileItem.Kind.Text -> FilePreviewState.Text(source.readText())
    file.kind == FileItem.Kind.Html -> FilePreviewState.Unavailable
    else -> FilePreviewState.Snapshot(source.read())
}

private suspend fun pdfPages(context: Context, data: ByteArray, widthPx: Int): List<ImageBitmap>? = withContext(Dispatchers.IO) {
    val staged = File.createTempFile("file-preview", ".pdf", context.cacheDir)
    try {
        staged.writeBytes(data)
        ParcelFileDescriptor.open(staged, ParcelFileDescriptor.MODE_READ_ONLY).use { descriptor ->
            PdfRenderer(descriptor).use { renderer ->
                (0 until minOf(renderer.pageCount, MAXIMUM_PDF_PAGES)).map { index ->
                    renderer.openPage(index).use { page ->
                        val scale = widthPx.toFloat() / page.width
                        createBitmap(widthPx, (page.height * scale).toInt().coerceAtLeast(1)).also {
                            it.eraseColor(Color.WHITE)
                            page.render(it, null, null, PdfRenderer.Page.RENDER_MODE_FOR_DISPLAY)
                        }.asImageBitmap()
                    }
                }.takeIf { it.isNotEmpty() }
            }
        }
    } finally {
        staged.delete()
    }
}

private const val MAXIMUM_PDF_PAGES = 200
private const val MAXIMUM_ZOOM = 8f
private const val DOUBLE_TAP_ZOOM = 3f

@Composable
fun ZoomableImageView(image: ImageBitmap, label: String) {
    var scale by remember(image) { mutableFloatStateOf(1f) }
    var offset by remember(image) { mutableStateOf(Offset.Zero) }
    val scope = rememberCoroutineScope()
    val transform = rememberTransformableState { _, zoom, pan, _ ->
        scale = (scale * zoom).coerceIn(1f, MAXIMUM_ZOOM)
        offset = if (scale == 1f) Offset.Zero else offset + pan
    }
    Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
        Image(
            image,
            contentDescription = label,
            modifier = Modifier
                .fillMaxSize()
                .pointerInput(image) {
                    detectTapGestures(onDoubleTap = { point ->
                        val start = scale
                        val target = if (start > 1f) 1f else DOUBLE_TAP_ZOOM
                        val center = Offset(size.width / 2f, size.height / 2f)
                        val end = if (target == 1f) Offset.Zero else (center - point) * (target - 1f)
                        val from = offset
                        scope.launch {
                            animate(0f, 1f, animationSpec = spring(dampingRatio = Spring.DampingRatioNoBouncy, stiffness = Spring.StiffnessMediumLow)) { fraction, _ ->
                                scale = start + (target - start) * fraction
                                offset = from + (end - from) * fraction
                            }
                        }
                    })
                }
                .transformable(transform)
                .graphicsLayer {
                    scaleX = scale
                    scaleY = scale
                    translationX = offset.x
                    translationY = offset.y
                }
                .testTag("files.preview.ready"),
        )
    }
}

@Composable
private fun ZoomablePDFView(pages: List<ImageBitmap>, label: String) {
    LazyColumn(
        Modifier.fillMaxSize().semantics { contentDescription = label }.testTag("files.preview.ready"),
        contentPadding = PaddingValues(OxSpacing.md),
        verticalArrangement = Arrangement.spacedBy(OxSpacing.md),
    ) {
        itemsIndexed(pages) { _, page ->
            Image(page, contentDescription = null, modifier = Modifier.fillMaxWidth().aspectRatio(page.width.toFloat() / page.height))
        }
    }
}

@Composable
private fun TextPreview(text: String, label: String) {
    SelectionContainer(Modifier.fillMaxSize().semantics { contentDescription = label }.testTag("files.preview.ready")) {
        Text(
            text,
            style = MaterialTheme.typography.bodyMedium.copy(fontFamily = FontFamily.Monospace),
            modifier = Modifier.fillMaxSize().verticalScroll(rememberScrollState()).padding(OxSpacing.lg),
        )
    }
}

@Composable
private fun OpenFileButton(label: String, open: () -> Unit) {
    OutlinedButton(onClick = open, modifier = Modifier.semantics { contentDescription = label }.testTag("files.preview.open")) {
        Icon(Icons.AutoMirrored.Outlined.InsertDriveFile, contentDescription = null, modifier = Modifier.size(18.dp))
        Spacer(Modifier.size(OxSpacing.sm))
        Text(stringResource(R.string.open_file))
    }
}

@Composable
internal fun FileUnavailable(description: String) {
    Column(
        Modifier.fillMaxSize().padding(OxSpacing.xl),
        verticalArrangement = Arrangement.spacedBy(OxSpacing.sm, Alignment.CenterVertically),
        horizontalAlignment = Alignment.CenterHorizontally,
    ) {
        Icon(Icons.Outlined.FolderOff, contentDescription = null, tint = LocalOxColors.current.muted, modifier = Modifier.size(40.dp))
        Text(stringResource(R.string.file_unavailable), style = MaterialTheme.typography.titleMedium)
        Text(description, style = MaterialTheme.typography.bodyMedium, color = LocalOxColors.current.secondary, textAlign = TextAlign.Center)
    }
}

package ai.openox.ox.client.features.files

import ai.openox.ox.client.features.conversation.ConversationFileResolver
import ai.openox.ox.client.features.conversation.FileRef
import ai.openox.ox.client.features.conversation.LocalConversationFileResolver
import ai.openox.ox.client.features.library.LibraryDestination
import ai.openox.ox.client.features.library.LibraryDestinationIcon
import ai.openox.ox.client.ui.LocalOxColors
import ai.openox.ox.diagnostics.OxLog
import ai.openox.ox.runtime.files.FileItem
import android.content.Context
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.Color
import android.graphics.pdf.PdfRenderer
import android.os.ParcelFileDescriptor
import android.util.LruCache
import androidx.compose.animation.AnimatedContent
import androidx.compose.animation.core.spring
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.togetherWith
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.outlined.InsertDriveFile
import androidx.compose.material.icons.outlined.Description
import androidx.compose.material.icons.outlined.Image
import androidx.compose.material.icons.outlined.PictureAsPdf
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import java.io.File
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import androidx.core.graphics.createBitmap

object FileThumbnail {
    enum class Style(val size: Dp, val cornerRadius: Dp, val namePadding: Dp, val showsName: Boolean) {
        Composer(28.dp, 7.dp, 4.dp, false),
        Transcript(96.dp, 12.dp, 6.dp, true),
        Row(44.dp, 8.dp, 0.dp, false),
        Library(52.dp, 18.dp, 0.dp, false),
    }

    private val cache = object : LruCache<String, ImageBitmap>(48 * 1024 * 1024) {
        override fun sizeOf(key: String, value: ImageBitmap): Int = value.width * value.height * 4
    }

    internal fun cached(file: FileRef, style: Style): ImageBitmap? = cache.get(key(file, style))

    internal suspend fun load(context: Context, file: FileRef, style: Style, targetPixels: Int, resolver: ConversationFileResolver): ImageBitmap? {
        val data = FilePreviewSource(file, resolver).read()
        val bitmap = withContext(Dispatchers.Default) {
            when (file.kind) {
                FileItem.Kind.Image -> thumbnail(data, targetPixels)
                FileItem.Kind.Pdf -> pdfThumbnail(context, data, targetPixels * 3)
                else -> null
            }
        } ?: return null
        return bitmap.asImageBitmap().also { cache.put(key(file, style), it) }
    }

    private fun key(file: FileRef, style: Style) = "${file.id}|${style.size.value}"

    private fun thumbnail(data: ByteArray, targetPixels: Int): Bitmap? {
        val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
        BitmapFactory.decodeByteArray(data, 0, data.size, bounds)
        if (bounds.outWidth <= 0 || bounds.outHeight <= 0) return null
        var sample = 1
        while (minOf(bounds.outWidth, bounds.outHeight) / (sample * 2) >= targetPixels) sample *= 2
        return BitmapFactory.decodeByteArray(data, 0, data.size, BitmapFactory.Options().apply { inSampleSize = sample })
    }

    private fun pdfThumbnail(context: Context, data: ByteArray, targetPixels: Int): Bitmap? {
        val staged = File.createTempFile("thumbnail", ".pdf", context.cacheDir)
        return try {
            staged.writeBytes(data)
            ParcelFileDescriptor.open(staged, ParcelFileDescriptor.MODE_READ_ONLY).use { descriptor ->
                PdfRenderer(descriptor).use { renderer ->
                    if (renderer.pageCount == 0) return null
                    renderer.openPage(0).use { page ->
                        val scale = targetPixels.toFloat() / maxOf(page.width, page.height)
                        createBitmap((page.width * scale).toInt().coerceAtLeast(1), (page.height * scale).toInt().coerceAtLeast(1)).also {
                            it.eraseColor(Color.WHITE)
                            page.render(it, null, null, PdfRenderer.Page.RENDER_MODE_FOR_DISPLAY)
                        }
                    }
                }
            }
        } finally {
            staged.delete()
        }
    }
}

@Composable
fun FileThumbnail(attachment: FileRef, style: FileThumbnail.Style, background: androidx.compose.ui.graphics.Color? = null) {
    val context = LocalContext.current
    val resolver = LocalConversationFileResolver.current
    val targetPixels = with(LocalDensity.current) { style.size.roundToPx() }
    var image by remember(attachment, style) { mutableStateOf(FileThumbnail.cached(attachment, style)) }
    LaunchedEffect(attachment, style, resolver) {
        if (image != null || resolver == null) return@LaunchedEffect
        if (attachment.kind != FileItem.Kind.Image && attachment.kind != FileItem.Kind.Pdf) return@LaunchedEffect
        image = try {
            FileThumbnail.load(context, attachment, style, targetPixels, resolver)
        } catch (error: CancellationException) {
            throw error
        } catch (error: Exception) {
            OxLog.error("FileThumbnail.read", error, "file" to attachment.name)
            null
        }
    }
    val shape = RoundedCornerShape(style.cornerRadius)
    val fill = background ?: if (style == FileThumbnail.Style.Library) LocalOxColors.current.chip else MaterialTheme.colorScheme.background
    Box(Modifier.size(style.size).clip(shape).background(fill, shape), contentAlignment = Alignment.Center) {
        AnimatedContent(image, transitionSpec = { fadeIn(spring()) togetherWith fadeOut(spring()) }, label = "thumbnail") { loaded ->
            if (loaded != null) {
                Image(loaded, contentDescription = null, contentScale = ContentScale.Crop, modifier = Modifier.fillMaxSize())
            } else when (attachment.kind) {
                FileItem.Kind.Image -> FilePreview(Icons.Outlined.Image, attachment.name, style)
                FileItem.Kind.Pdf -> FilePreview(Icons.Outlined.PictureAsPdf, attachment.name, style)
                FileItem.Kind.Text -> FilePreview(Icons.Outlined.Description, attachment.name, style)
                FileItem.Kind.Html -> LibraryPreview(attachment.name, style)
                FileItem.Kind.File -> FilePreview(Icons.AutoMirrored.Outlined.InsertDriveFile, attachment.name, style)
            }
        }
    }
}

@Composable
private fun FilePreview(icon: ImageVector, name: String, style: FileThumbnail.Style) {
    Column(horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.spacedBy(4.dp)) {
        Icon(icon, contentDescription = null, tint = MaterialTheme.colorScheme.onSurface)
        if (style.showsName) ThumbnailName(name, style)
    }
}

@Composable
private fun LibraryPreview(name: String, style: FileThumbnail.Style) {
    Column(horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.spacedBy(4.dp)) {
        LibraryDestinationIcon(LibraryDestination.Files, tint = MaterialTheme.colorScheme.onSurface)
        if (style.showsName) ThumbnailName(name, style)
    }
}

@Composable
private fun ThumbnailName(name: String, style: FileThumbnail.Style) {
    Text(
        name,
        style = MaterialTheme.typography.labelSmall,
        color = LocalOxColors.current.muted,
        maxLines = 1,
        overflow = TextOverflow.MiddleEllipsis,
        modifier = Modifier.padding(horizontal = style.namePadding),
    )
}

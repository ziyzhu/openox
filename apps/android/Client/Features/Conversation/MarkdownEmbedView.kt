package ai.openox.ox.client.features.conversation

import ai.openox.ox.R
import ai.openox.ox.client.features.files.AttachmentChip
import ai.openox.ox.client.ui.LocalOxColors
import ai.openox.ox.client.ui.OxSpacing
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.size
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.Description
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextDecoration
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import ai.openox.ox.runtime.conversations.WidgetMediaSource

/** A `![alt](path)` line in a reply: an inline image or video, or a file card, as iOS MarkdownEmbedView. */
@Composable
fun MarkdownEmbedView(path: String, layout: ImageWidgetView.Layout = ImageWidgetView.Layout.Fit, onOpenFile: ((FileRef) -> Unit)? = null) {
    val extension = path.substringAfterLast('/').substringAfterLast('.', "").lowercase()
    if (path.startsWith("https:")) {
        if (extension in VIDEO_EXTENSIONS) VideoWidgetView(WidgetMediaSource.Remote(path)) else ImageWidgetView(WidgetMediaSource.Remote(path), layout = layout)
        return
    }
    val resolver = LocalConversationFileResolver.current
    val file = FileRef(path.substringAfterLast('/'), path = path, attachmentId = null)
    when {
        resolver == null -> RemovedLine(file.name)
        extension in IMAGE_EXTENSIONS -> ImageWidgetView(WidgetMediaSource.Artifact(file), layout = layout)
        extension in VIDEO_EXTENSIONS -> VideoWidgetView(WidgetMediaSource.Artifact(file))
        extension in HTML_EXTENSIONS -> InlineCanvasCard(file, onOpenFile)
        else -> AttachmentChip(file) { onOpenFile?.invoke(it) }
    }
}

@Composable
private fun RemovedLine(name: String) {
    val label = stringResource(R.string.file_deleted, name)
    Row(
        Modifier.heightIn(min = OxSpacing.touch).semantics(mergeDescendants = true) { contentDescription = label }.testTag("conversation.message.file.$name"),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(OxSpacing.sm),
    ) {
        Icon(Icons.Outlined.Description, null, tint = LocalOxColors.current.muted, modifier = Modifier.size(18.dp))
        Text(name, style = MaterialTheme.typography.bodyLarge.copy(textDecoration = TextDecoration.LineThrough), color = LocalOxColors.current.muted,
            maxLines = 1, overflow = TextOverflow.MiddleEllipsis)
    }
}

private val IMAGE_EXTENSIONS = setOf("png", "jpg", "jpeg", "gif", "webp", "heic", "heif", "bmp", "svg")
private val VIDEO_EXTENSIONS = setOf("mp4", "m4v", "mov", "webm", "3gp", "mkv", "m3u8")
private val HTML_EXTENSIONS = setOf("html", "htm")

package ai.openox.ox.client.features.files

import ai.openox.ox.client.features.conversation.FileRef
import ai.openox.ox.client.features.conversation.LocalConversationFileResolver
import ai.openox.ox.client.ui.LocalOxColors
import ai.openox.ox.client.ui.OxSpacing
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.KeyboardArrowRight
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp

@Composable
fun FileLibraryRow(
    file: FileRef,
    modifier: Modifier = Modifier,
    disclosure: Boolean = true,
    showsContainer: Boolean = true,
    horizontalPadding: Dp = OxSpacing.md,
    verticalPadding: Dp = OxSpacing.md,
) {
    Row(
        modifier = modifier
            .fillMaxWidth()
            .then(if (showsContainer) Modifier.background(MaterialTheme.colorScheme.surface, RoundedCornerShape(24.dp)) else Modifier)
            .padding(horizontal = horizontalPadding, vertical = verticalPadding),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(OxSpacing.md),
    ) {
        FileThumbnail(file, FileThumbnail.Style.Library, background = if (showsContainer) LocalOxColors.current.chip else MaterialTheme.colorScheme.surface)
        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(OxSpacing.xs)) {
            Text(file.name, style = MaterialTheme.typography.bodyLarge, maxLines = 2, overflow = TextOverflow.Ellipsis)
            file.name.substringAfterLast('.', "").takeIf { it.isNotEmpty() && it != file.name }?.let { type ->
                Text(type.uppercase(), style = MaterialTheme.typography.bodySmall, color = LocalOxColors.current.secondary, maxLines = 1)
            }
        }
        if (disclosure) Icon(Icons.AutoMirrored.Filled.KeyboardArrowRight, contentDescription = null, tint = LocalOxColors.current.muted, modifier = Modifier.size(20.dp))
    }
}

@Composable
fun FilePreviewPresentation(preview: FileZoomPreview, actions: FileActions, onDismiss: () -> Unit) {
    val resolver = LocalConversationFileResolver.current
    val source = remember(preview.file, resolver) { FilePreviewSource(preview.file, resolver) }
    if (preview.file.usesDedicatedPreview) FileNavigationPage(preview, source, actions, onDismiss)
    else FileZoomPreviewScreen(preview, source, actions, onDismiss)
}

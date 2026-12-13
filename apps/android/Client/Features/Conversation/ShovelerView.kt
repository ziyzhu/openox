package ai.openox.ox.client.features.conversation

import ai.openox.ox.client.features.files.AttachmentChip
import ai.openox.ox.client.ui.LocalOxColors
import ai.openox.ox.client.ui.OxSpacing
import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.background
import androidx.compose.foundation.gestures.snapping.SnapPosition
import androidx.compose.foundation.gestures.snapping.rememberSnapFlingBehavior
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.lazy.LazyRow
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import ai.openox.ox.runtime.conversations.WidgetMediaSource
import ai.openox.ox.runtime.conversations.ShovelerCard

/** A horizontal, snapping row of image, file or text cards, as iOS ShovelerView. */
@OptIn(ExperimentalFoundationApi::class)
@Composable
fun ShovelerView(cards: List<ShovelerCard>, accessibilityPrefix: String, onOpenFile: (FileRef) -> Unit) {
    val list = rememberLazyListState()
    LazyRow(
        state = list,
        flingBehavior = rememberSnapFlingBehavior(list, SnapPosition.Start),
        horizontalArrangement = Arrangement.spacedBy(OxSpacing.md),
        modifier = Modifier.fillMaxWidth().testTag(accessibilityPrefix),
    ) {
        itemsIndexed(cards) { index, card ->
            val sourceID = "$accessibilityPrefix.card.${card.artifact?.name ?: "none"}.$index"
            Box(Modifier.widthIn(min = 160.dp, max = 280.dp)) {
                val file = card.artifact
                if (file != null) {
                    Column(Modifier.testTag(sourceID), verticalArrangement = Arrangement.spacedBy(OxSpacing.xs)) {
                        AttachmentChip(file, onOpenFile)
                        card.title?.let { Text(it, style = MaterialTheme.typography.titleSmall, maxLines = 2, overflow = TextOverflow.Ellipsis) }
                        card.description?.let { Text(it, style = MaterialTheme.typography.bodyMedium, color = LocalOxColors.current.muted, maxLines = 3, overflow = TextOverflow.Ellipsis) }
                    }
                } else {
                    ShovelerCardView(card)
                }
            }
        }
    }
}

@Composable
private fun ShovelerCardView(card: ShovelerCard) {
    val shape = RoundedCornerShape(12.dp)
    Column(Modifier.clip(shape).background(MaterialTheme.colorScheme.background).semantics(mergeDescendants = true) {}) {
        card.image?.takeIf { it.startsWith("https://") }?.let { url ->
            Box(Modifier.height(160.dp)) {
                ImageWidgetView(WidgetMediaSource.Remote(url), Modifier.height(160.dp))
                card.badge?.let { Badge(it, Modifier.align(Alignment.TopStart).padding(OxSpacing.sm)) }
            }
        }
        val showsImage = card.image?.startsWith("https://") == true
        if (card.title != null || card.description != null || (!showsImage && card.badge != null)) {
            Column(Modifier.fillMaxWidth().padding(OxSpacing.md), verticalArrangement = Arrangement.spacedBy(OxSpacing.xs)) {
                if (!showsImage) card.badge?.let { Badge(it) }
                card.title?.let { Text(it, style = MaterialTheme.typography.titleMedium, maxLines = 2, overflow = TextOverflow.Ellipsis) }
                card.description?.let { Text(it, style = MaterialTheme.typography.bodyMedium, color = LocalOxColors.current.muted, maxLines = 3, overflow = TextOverflow.Ellipsis) }
            }
        }
    }
}

@Composable
private fun Badge(text: String, modifier: Modifier = Modifier) {
    Text(
        text,
        style = MaterialTheme.typography.labelMedium,
        modifier = modifier.background(LocalOxColors.current.glass, CircleShape).padding(horizontal = OxSpacing.sm, vertical = OxSpacing.xs),
    )
}

package ai.openox.ox.client.features.conversation

import ai.openox.ox.R
import ai.openox.ox.client.ui.LocalOxColors
import ai.openox.ox.client.ui.OxSpacing
import ai.openox.ox.platform.models.DiffDocument
import androidx.compose.foundation.ScrollState
import androidx.compose.foundation.background
import androidx.compose.ui.draw.drawWithContent
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.BlendMode
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.CompositingStrategy
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.foundation.border
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.RowScope
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.pluralStringResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp

/** The language label, diff file count and trailing controls above a code fence, as iOS CodeBlockHeader. */
@Composable
fun CodeBlockHeader(language: String?, code: String? = null, isStreaming: Boolean = false, controls: @Composable RowScope.() -> Unit = {}) {
    val diff = DiffDocument.supports(language)
    Row(Modifier.fillMaxWidth().heightIn(min = 22.dp), verticalAlignment = Alignment.Top, horizontalArrangement = Arrangement.spacedBy(OxSpacing.sm)) {
        Text(
            if (diff) stringResource(R.string.code_diff) else language ?: stringResource(R.string.code_text),
            style = MaterialTheme.typography.labelMedium.copy(fontWeight = FontWeight.Medium),
            color = MaterialTheme.colorScheme.onSurface,
        )
        Spacer(Modifier.weight(1f))
        if (diff && code != null && !isStreaming) {
            val files = remember(code) { DiffDocument(code).files.size }
            if (files > 0) Text(pluralStringResource(R.plurals.code_files, files, files), style = MaterialTheme.typography.labelMedium, color = LocalOxColors.current.muted)
        }
        controls()
    }
}

/** The rounded, outlined surface of a code fence that scrolls its body sideways, as iOS CodeBlockSurface. */
@Composable
fun CodeBlockSurface(scrollsHorizontally: Boolean = true, header: @Composable () -> Unit, content: @Composable () -> Unit) {
    val colors = LocalOxColors.current
    val shape = RoundedCornerShape(24.dp)
    Column(
        Modifier.fillMaxWidth().background(colors.codeSurface, shape).border(1.dp, colors.codeBorder, shape).padding(vertical = OxSpacing.lg),
        verticalArrangement = Arrangement.spacedBy(OxSpacing.lg),
    ) {
        Box(Modifier.padding(horizontal = OxSpacing.lg)) { header() }
        if (scrollsHorizontally) {
            val scroll = rememberScrollState()
            Box(Modifier.fillMaxWidth().codeEdgeFade(scroll).horizontalScroll(scroll).padding(horizontal = OxSpacing.lg)) { content() }
        } else {
            content()
        }
    }
}

/** A titled, selectable code fence with syntax colors or a diff body, as iOS CodeBlockView. */
@Composable
fun CodeBlockView(code: String, accessibilityIdentifier: String, language: String? = null, title: String? = null) {
    Column(Modifier.testTag(accessibilityIdentifier), verticalArrangement = Arrangement.spacedBy(OxSpacing.xs)) {
        title?.let {
            Text(it, style = MaterialTheme.typography.labelLarge, color = MaterialTheme.colorScheme.onSurface, modifier = Modifier.padding(horizontal = OxSpacing.lg))
        }
        CodeBlockSurface(
            scrollsHorizontally = !DiffDocument.supports(language),
            header = { CodeBlockHeader(language, code) },
        ) {
            if (DiffDocument.supports(language)) DiffCodeBlockBody(code, accessibilityIdentifier)
            else SelectableText(code = code, language = language)
        }
    }
}

private fun Modifier.codeEdgeFade(scroll: ScrollState): Modifier = graphicsLayer { compositingStrategy = CompositingStrategy.Offscreen }.drawWithContent {
    drawContent()
    val edge = OxSpacing.lg.toPx()
    if (scroll.canScrollBackward) {
        drawRect(Brush.horizontalGradient(listOf(Color.Transparent, Color.Black), startX = 0f, endX = edge), size = Size(edge, size.height), blendMode = BlendMode.DstIn)
    }
    if (scroll.canScrollForward) {
        drawRect(
            Brush.horizontalGradient(listOf(Color.Black, Color.Transparent), startX = size.width - edge, endX = size.width),
            topLeft = Offset(size.width - edge, 0f), size = Size(edge, size.height), blendMode = BlendMode.DstIn,
        )
    }
}

package ai.openox.ox.client.features.conversation

import ai.openox.ox.R
import ai.openox.ox.client.ui.LocalOxColors
import ai.openox.ox.client.ui.OxSpacing
import ai.openox.ox.client.ui.pressable
import ai.openox.ox.diagnostics.OxLog
import ai.openox.ox.platform.models.DiffDocument
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.core.Spring
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.core.spring
import androidx.compose.animation.expandVertically
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.shrinkVertically
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.KeyboardArrowRight
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.rotate
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.luminance
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.unit.dp

private val disclosureSpring = spring<Float>(dampingRatio = Spring.DampingRatioNoBouncy, stiffness = Spring.StiffnessMediumLow)

/** A diff or patch fence split into collapsible per-file sections with change counts and line numbers, as iOS DiffCodeBlockBody. */
@Composable
fun DiffCodeBlockBody(code: String, accessibilityIdentifier: String, isStreaming: Boolean = false) {
    val document = remember(code) { DiffDocument(code) }
    Column(Modifier.fillMaxWidth()) {
        if (document.files.isEmpty()) {
            DiffHunkBody(document.codeLines)
        } else {
            document.files.forEach { file ->
                if (file.id != document.files.first().id) HorizontalDivider(Modifier.padding(horizontal = OxSpacing.lg), color = LocalOxColors.current.outline)
                DiffFileSection(file, "$accessibilityIdentifier.file.${file.id}", isStreaming)
            }
        }
    }
}

@Composable
private fun DiffFileSection(file: DiffDocument.File, accessibilityIdentifier: String, isStreaming: Boolean) {
    var expanded by rememberSaveable(accessibilityIdentifier) { mutableStateOf(true) }
    val rotation by animateFloatAsState(if (expanded) 90f else 0f, disclosureSpring, label = "disclosure")
    val muted = LocalOxColors.current.muted
    val expandedLabel = stringResource(if (expanded) R.string.expanded else R.string.collapsed)
    Column(Modifier.fillMaxWidth().padding(bottom = if (expanded) OxSpacing.md else 0.dp), verticalArrangement = Arrangement.spacedBy(OxSpacing.sm)) {
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .heightIn(min = OxSpacing.touch)
                .pressable({
                    expanded = !expanded
                    OxLog.info("Diff.fileDisclosure", "file" to file.id, "expanded" to expanded)
                }, enabled = true)
                .padding(horizontal = OxSpacing.lg)
                .semantics { stateDescription = expandedLabel }
                .testTag(accessibilityIdentifier),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(OxSpacing.sm),
        ) {
            Icon(Icons.AutoMirrored.Filled.KeyboardArrowRight, null, modifier = Modifier.size(14.dp).rotate(rotation))
            Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(OxSpacing.xs)) {
                Text(file.path ?: stringResource(R.string.file), style = MaterialTheme.typography.labelLarge, maxLines = 2, overflow = TextOverflow.MiddleEllipsis)
                if (file.change == DiffDocument.File.Change.Renamed) file.oldPath?.let {
                    Text(it, style = MaterialTheme.typography.labelMedium, color = muted, maxLines = 1, overflow = TextOverflow.MiddleEllipsis)
                }
            }
            if (file.change != DiffDocument.File.Change.Modified) {
                Text(stringResource(changeLabel(file.change)), style = MaterialTheme.typography.labelMedium, color = muted)
            }
            if (!isStreaming && file.additions + file.deletions > 0) DiffChangeCounts(file.additions, file.deletions)
        }
        AnimatedVisibility(expanded, enter = fadeIn() + expandVertically(), exit = fadeOut() + shrinkVertically()) {
            Column(verticalArrangement = Arrangement.spacedBy(OxSpacing.sm)) {
                when {
                    file.change == DiffDocument.File.Change.Binary -> DiffNote(stringResource(R.string.diff_binary_changed))
                    file.hunks.all { it.lines.isEmpty() } -> DiffNote(stringResource(if (isStreaming) R.string.diff_receiving else R.string.diff_no_text_changes))
                    else -> file.hunks.forEach { hunk ->
                        if (hunk.id != file.hunks.first().id) HorizontalDivider(Modifier.padding(horizontal = OxSpacing.lg), color = LocalOxColors.current.outline)
                        if (hunk.lines.isNotEmpty()) DiffHunkBody(hunk.lines)
                    }
                }
            }
        }
    }
}

@Composable
internal fun DiffNote(text: String) {
    Text(text, style = MaterialTheme.typography.labelMedium, color = LocalOxColors.current.muted, modifier = Modifier.padding(horizontal = OxSpacing.lg))
}

private fun changeLabel(change: DiffDocument.File.Change): Int = when (change) {
    DiffDocument.File.Change.Modified -> R.string.diff_modified
    DiffDocument.File.Change.Added -> R.string.diff_added
    DiffDocument.File.Change.Deleted -> R.string.diff_deleted
    DiffDocument.File.Change.Renamed -> R.string.diff_renamed
    DiffDocument.File.Change.Binary -> R.string.diff_binary
}

/** Added and removed line counts, as iOS DiffChangeCounts. */
@Composable
fun DiffChangeCounts(additions: Int, deletions: Int) {
    val label = stringResource(R.string.diff_counts, additions, deletions)
    val dark = LocalOxColors.current.conversationSurface.luminance() < 0.5f
    Row(Modifier.semantics(mergeDescendants = true) { contentDescription = label }, horizontalArrangement = Arrangement.spacedBy(OxSpacing.sm)) {
        val style = MaterialTheme.typography.labelMedium.copy(fontFeatureSettings = "tnum")
        if (additions > 0) Text("+$additions", style = style, color = DiffColors.addition(dark))
        if (deletions > 0) Text("−$deletions", style = style, color = DiffColors.deletion(dark))
    }
}

/** Numbered, colored diff lines that scroll sideways and can be selected, as iOS DiffHunkBody. */
@Composable
fun DiffHunkBody(lines: List<DiffDocument.CodeLine>) {
    val dark = LocalOxColors.current.conversationSurface.luminance() < 0.5f
    val muted = LocalOxColors.current.muted
    val context = MaterialTheme.colorScheme.onSurface
    val numbered = lines.any { it.oldNumber != null || it.newNumber != null }
    val digits = (lines.maxOfOrNull { maxOf(it.oldNumber ?: 0, it.newNumber ?: 0) } ?: 0).toString().length
    val numbers = remember(lines) {
        lines.joinToString("\n") { "${(it.oldNumber?.toString() ?: "").padStart(digits)} ${(it.newNumber?.toString() ?: "").padStart(digits)}" }
    }
    val text = remember(lines, dark, context) {
        buildAnnotatedString {
            lines.forEachIndexed { index, line ->
                withStyle(SpanStyle(color = DiffColors.foreground(line.kind, dark, context))) {
                    append(DiffColors.marker(line.kind) + line.text)
                }
                if (index < lines.lastIndex) append('\n')
            }
        }
    }
    Row(Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()).padding(horizontal = OxSpacing.lg), horizontalArrangement = Arrangement.spacedBy(OxSpacing.md)) {
        if (numbered) Text(numbers, style = SelectableText.codeStyle, color = muted, softWrap = false)
        SelectableText(text, style = SelectableText.codeStyle, softWrap = false)
        Spacer(Modifier.width(0.dp))
    }
}

/** Diff line colors, as iOS DiffColors. */
object DiffColors {
    fun addition(dark: Boolean) = Color(if (dark) 0xFF8ED99C else 0xFF246B35)
    fun deletion(dark: Boolean) = Color(if (dark) 0xFFFFA2AD else 0xFFB52D40)
    fun metadata(dark: Boolean) = Color(if (dark) 0xFF9BAAB8 else 0xFF5D6C79)

    fun foreground(kind: DiffDocument.Kind, dark: Boolean, context: Color): Color = when (kind) {
        DiffDocument.Kind.Addition -> addition(dark)
        DiffDocument.Kind.Deletion -> deletion(dark)
        DiffDocument.Kind.Metadata, DiffDocument.Kind.Hunk -> metadata(dark)
        DiffDocument.Kind.Context -> context
    }

    fun marker(kind: DiffDocument.Kind): String = when (kind) {
        DiffDocument.Kind.Addition -> "+"
        DiffDocument.Kind.Deletion -> "−"
        else -> " "
    }
}

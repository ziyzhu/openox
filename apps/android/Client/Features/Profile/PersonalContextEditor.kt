package ai.openox.ox.client.features.profile

import ai.openox.ox.R
import ai.openox.ox.android.Platform
import ai.openox.ox.client.ui.ChipButton
import ai.openox.ox.client.ui.ChipStyle
import ai.openox.ox.client.ui.GlassCircleButton
import ai.openox.ox.client.ui.LocalOxColors
import ai.openox.ox.client.ui.OxSpacing
import ai.openox.ox.client.ui.SettingsScaffold
import ai.openox.ox.client.ui.rememberCopyFeedback
import ai.openox.ox.diagnostics.OxLog
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.input.TextFieldState
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Check
import androidx.compose.material.icons.outlined.ContentCopy
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp

/** A guided plain-text editor for personal Profile context with Copy and Save, as iOS PersonalContextEditor. */
@Composable
fun PersonalContextEditor(
    title: String,
    guidance: String,
    editorIdentifier: String,
    saveIdentifier: String,
    copyIdentifier: String,
    logName: String,
    platform: Platform,
    draft: TextFieldState,
    saved: String?,
    write: () -> Unit,
    onBack: () -> Unit,
    content: (@Composable () -> Unit)? = null,
) {
    val copyFeedback = rememberCopyFeedback(platform)
    val focus = LocalFocusManager.current
    val text = draft.text.toString()
    val dirty = saved != null && text != saved
    val save = {
        OxLog.info("$logName.save", "chars" to draft.text.length)
        write()
        focus.clearFocus()
    }
    val latestSave by rememberUpdatedState(save)
    val latestDirty by rememberUpdatedState(dirty)
    DisposableEffect(Unit) { onDispose { if (latestDirty) latestSave() } }
    SettingsScaffold(
        title, "${editorIdentifier}Page", onBack = onBack,
        action = {
            Row(horizontalArrangement = Arrangement.spacedBy(OxSpacing.sm)) {
                GlassCircleButton(
                    if (copyFeedback.didCopy) Icons.Filled.Check else Icons.Outlined.ContentCopy,
                    stringResource(if (copyFeedback.didCopy) R.string.copied else R.string.copy),
                    copyIdentifier,
                    enabled = text.isNotEmpty(),
                ) { copyFeedback.copy(text, "$logName.copy", "chars" to text.length) }
                ChipButton(stringResource(R.string.save), saveIdentifier, style = ChipStyle.Primary, enabled = dirty, onClick = save)
            }
        },
    ) {
        Text(guidance, style = MaterialTheme.typography.bodySmall, color = LocalOxColors.current.muted)
        content?.invoke() ?: Box(
            Modifier.fillMaxWidth().heightIn(min = 280.dp).background(MaterialTheme.colorScheme.surface, RoundedCornerShape(24.dp)).padding(OxSpacing.lg),
        ) {
            BasicTextField(
                state = draft,
                textStyle = MaterialTheme.typography.bodyLarge.copy(color = MaterialTheme.colorScheme.onSurface),
                cursorBrush = SolidColor(MaterialTheme.colorScheme.primary),
                modifier = Modifier.fillMaxSize().testTag(editorIdentifier),
            )
        }
    }
}

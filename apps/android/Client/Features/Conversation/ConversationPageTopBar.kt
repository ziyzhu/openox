package ai.openox.ox.client.features.conversation

import ai.openox.ox.R
import ai.openox.ox.client.ui.LocalOxColors
import ai.openox.ox.client.ui.OxSpacing
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Tune
import androidx.compose.material.icons.outlined.BarChart
import androidx.compose.material.icons.outlined.ContentCopy
import androidx.compose.material.icons.outlined.Delete
import androidx.compose.material.icons.outlined.DriveFileRenameOutline
import androidx.compose.material.icons.outlined.Folder
import androidx.compose.material.icons.outlined.Share
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
@Composable
internal fun Header(
    state: ChatState,
    canChangeModel: Boolean,
    canRename: Boolean,
    canDelete: Boolean,
    hasFiles: Boolean,
    onSidebar: () -> Unit,
    onModel: () -> Unit,
    onTemporary: () -> Unit,
    onFiles: () -> Unit,
    onCopy: () -> Unit,
    onExport: () -> Unit,
    onRename: () -> Unit,
    onDelete: () -> Unit,
    onParent: (String) -> Unit,
    usageTitle: String?,
    onShowUsage: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val surface = LocalOxColors.current.conversationSurface
    val pickModel = if ((state.isDraft && state.conversationId == null) || (canChangeModel && state.conversationId != null && !state.phase.isActive)) onModel else ({})
    Column(modifier.fillMaxWidth()) {
        ConversationHeader(
            title = state.title ?: stringResource(R.string.conversation_untitled),
            agentTitle = state.agentName,
            parent = state.parentId?.let { id -> ConversationAgentButton.Parent(state.parentTitle) { onParent(id) } },
            iconButtonSize = OxSpacing.touch,
            onShowSidebar = onSidebar,
            onPickModel = pickModel,
            modifier = Modifier.background(surface).statusBarsPadding().padding(top = OxSpacing.sm, bottom = OxSpacing.xs),
        ) {
            if (state.conversationId == null) {
                TemporaryConversationButton(state.temporary, onTemporary)
            } else {
                ConversationOverflowMenu { close ->
                    if (canChangeModel && !state.phase.isActive) {
                        DropdownMenuItem(text = { Text(stringResource(R.string.models)) }, leadingIcon = { Icon(Icons.Filled.Tune, null) },
                            onClick = { close(); onModel() }, modifier = Modifier.testTag("conversation.modelMenuItem"))
                    }
                    usageTitle?.let { title ->
                        DropdownMenuItem(text = { Text(title) }, leadingIcon = { Icon(Icons.Outlined.BarChart, null) },
                            onClick = { close(); onShowUsage() }, modifier = Modifier.testTag("conversation.usage.open"))
                    }
                    if (hasFiles || state.items.isNotEmpty()) HorizontalDivider()
                    if (hasFiles) {
                        DropdownMenuItem(text = { Text(stringResource(R.string.files)) }, leadingIcon = { Icon(Icons.Outlined.Folder, null) },
                            onClick = { close(); onFiles() }, modifier = Modifier.testTag("conversation.file.open"))
                    }
                    DropdownMenuItem(text = { Text(stringResource(R.string.copy)) }, leadingIcon = { Icon(Icons.Outlined.ContentCopy, null) },
                        onClick = { close(); onCopy() }, modifier = Modifier.testTag("conversation.copy"))
                    DropdownMenuItem(text = { Text(stringResource(R.string.export)) }, leadingIcon = { Icon(Icons.Outlined.Share, null) },
                        onClick = { close(); onExport() }, modifier = Modifier.testTag("conversation.export"))
                    if (canRename) DropdownMenuItem(text = { Text(stringResource(R.string.rename)) }, leadingIcon = { Icon(Icons.Outlined.DriveFileRenameOutline, null) },
                        onClick = { close(); onRename() }, modifier = Modifier.testTag("conversation.rename"))
                    if (canDelete) {
                        DropdownMenuItem(text = { Text(stringResource(R.string.delete), color = MaterialTheme.colorScheme.error) },
                            leadingIcon = { Icon(Icons.Outlined.Delete, null, tint = MaterialTheme.colorScheme.error) },
                            onClick = { close(); onDelete() }, modifier = Modifier.testTag("conversation.delete"))
                    }
                }
            }
        }
        Spacer(Modifier.fillMaxWidth().height(OxSpacing.lg).background(Brush.verticalGradient(listOf(surface, surface.copy(alpha = 0f)))))
    }
}

package ai.openox.ox.client.features.conversation

import ai.openox.ox.R
import ai.openox.ox.client.automation.automation
import ai.openox.ox.client.ui.LocalOxColors
import ai.openox.ox.client.ui.OxSpacing
import ai.openox.ox.client.ui.glass
import ai.openox.ox.client.ui.pressable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.Undo
import androidx.compose.material.icons.filled.Tune
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.role
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp

/** The centered capsule naming the conversation and its agent, opening agent and model settings, as iOS ConversationAgentButton. */
@Composable
fun ConversationAgentButton(title: String, agent: String?, parent: ConversationAgentButton.Parent?, size: Dp, modifier: Modifier = Modifier, action: () -> Unit) {
    var menu by remember { mutableStateOf(false) }
    val parentTitle = parent?.let { it.title ?: stringResource(R.string.deleted_conversation) }
    val subtitle = listOfNotNull(parentTitle, agent).takeIf { it.isNotEmpty() }?.joinToString(" · ")
    val value = listOfNotNull(
        parentTitle?.let { stringResource(R.string.from_parent, it) },
        agent?.let { stringResource(R.string.agent_named, it) },
    ).joinToString(", ")
    Box(modifier) {
        Column(
            modifier = Modifier
                .heightIn(min = size)
                .glass(CircleShape)
                .clip(CircleShape)
                .pressable({ if (parent != null) menu = true else action() }, enabled = true)
                .padding(horizontal = OxSpacing.md, vertical = OxSpacing.xs)
                .clearAndSetSemantics {
                    contentDescription = title
                    stateDescription = value
                    role = Role.Button
                }
                .testTag("conversation.agentPicker"),
            horizontalAlignment = Alignment.CenterHorizontally,
            verticalArrangement = Arrangement.Center,
        ) {
            Text(title, style = MaterialTheme.typography.labelLarge, color = MaterialTheme.colorScheme.onSurface, maxLines = 1, overflow = TextOverflow.Ellipsis)
            subtitle?.let {
                Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(OxSpacing.xs)) {
                    if (parent != null) Icon(Icons.AutoMirrored.Filled.Undo, null, tint = LocalOxColors.current.muted, modifier = Modifier.size(12.dp))
                    Text(it, style = MaterialTheme.typography.labelMedium, color = LocalOxColors.current.muted, maxLines = 1, overflow = TextOverflow.Ellipsis)
                }
            }
        }
        if (parent != null) {
            DropdownMenu(expanded = menu, onDismissRequest = { menu = false }, shape = MaterialTheme.shapes.extraLarge, modifier = Modifier.automation()) {
                DropdownMenuItem(
                    text = { Text(parent.title?.let { stringResource(R.string.open_named, it) } ?: stringResource(R.string.parent_deleted)) },
                    leadingIcon = { Icon(Icons.AutoMirrored.Filled.Undo, null) },
                    enabled = parent.title != null,
                    onClick = { menu = false; parent.open() },
                    modifier = Modifier.testTag("conversation.children.parent"),
                )
                DropdownMenuItem(
                    text = { Text(stringResource(R.string.agent_and_model)) },
                    leadingIcon = { Icon(Icons.Filled.Tune, null) },
                    onClick = { menu = false; action() },
                    modifier = Modifier.testTag("conversation.modelMenuItem"),
                )
            }
        }
    }
}

object ConversationAgentButton {
    class Parent(val title: String?, val open: () -> Unit)
}

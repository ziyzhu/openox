package ai.openox.ox.client.features.conversation

import ai.openox.ox.R
import ai.openox.ox.client.automation.automation
import ai.openox.ox.client.ui.GlassCircle
import ai.openox.ox.client.ui.GlassCircleButton
import ai.openox.ox.client.ui.OxSpacing
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.RowScope
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.MoreHoriz
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.MaterialTheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.PathEffect
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp

/** The sidebar button, centered agent button and trailing control above a conversation, as iOS ConversationHeader. */
@Composable
fun ConversationHeader(
    title: String,
    agentTitle: String?,
    parent: ConversationAgentButton.Parent?,
    iconButtonSize: Dp,
    onShowSidebar: () -> Unit,
    onPickModel: () -> Unit,
    modifier: Modifier = Modifier,
    trailing: @Composable RowScope.() -> Unit,
) {
    Row(
        modifier = modifier.fillMaxWidth().padding(horizontal = OxSpacing.lg).padding(bottom = OxSpacing.xs),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        SidebarMenuButton(onShowSidebar)
        Box(Modifier.weight(1f), contentAlignment = Alignment.Center) {
            ConversationAgentButton(title, agentTitle, parent, iconButtonSize, action = onPickModel)
        }
        trailing()
    }
}

/** Starts or ends a temporary conversation, as iOS TemporaryConversationButton. */
@Composable
fun TemporaryConversationButton(isActive: Boolean, action: () -> Unit) {
    val value = stringResource(if (isActive) R.string.on else R.string.off)
    Box(Modifier.semantics {
        stateDescription = value
        selected = isActive
    }) {
        GlassCircle(stringResource(if (isActive) R.string.temporary_toggle_off else R.string.temporary_toggle), "conversation.temporaryToggle", action) {
            TemporaryConversationIcon(isActive)
        }
    }
}

/** The ellipsis menu of conversation actions, as iOS ConversationOverflowMenu. */
@Composable
fun ConversationOverflowMenu(enabled: Boolean = true, content: @Composable ColumnScope.(close: () -> Unit) -> Unit) {
    var open by remember { mutableStateOf(false) }
    Box {
        GlassCircleButton(Icons.Filled.MoreHoriz, stringResource(R.string.more), "conversation.more", enabled = enabled) { open = true }
        DropdownMenu(expanded = open, onDismissRequest = { open = false }, shape = MaterialTheme.shapes.extraLarge, modifier = Modifier.automation()) {
            content { open = false }
        }
    }
}

/** Opens the conversation history, as iOS SidebarMenuButton. */
@Composable
fun SidebarMenuButton(action: () -> Unit) {
    GlassCircle(stringResource(R.string.open_sidebar), "conversation.openSidebar", action) {
        val color = MaterialTheme.colorScheme.onSurface
        Canvas(Modifier.size(width = 19.dp, height = 9.dp)) {
            val stroke = 2.5.dp.toPx()
            drawLine(color, Offset(stroke / 2, stroke / 2), Offset(size.width - stroke / 2, stroke / 2), stroke, StrokeCap.Round)
            drawLine(color, Offset(stroke / 2, size.height - stroke / 2), Offset(12.dp.toPx() - stroke / 2, size.height - stroke / 2), stroke, StrokeCap.Round)
        }
    }
}

/** The dashed circle, filled when on, that marks a temporary conversation, as iOS TemporaryConversationIcon. */
@Composable
fun TemporaryConversationIcon(isActive: Boolean) {
    val color = if (isActive) MaterialTheme.colorScheme.primary else MaterialTheme.colorScheme.onSurface
    Canvas(Modifier.size(22.dp)) {
        drawCircle(
            color = color,
            radius = size.minDimension / 2 - 1.dp.toPx(),
            style = Stroke(width = 2.dp.toPx(), cap = StrokeCap.Round, pathEffect = PathEffect.dashPathEffect(floatArrayOf(5.dp.toPx(), 3.5.dp.toPx()))),
        )
        if (isActive) drawCircle(color = color, radius = size.minDimension / 5)
    }
}

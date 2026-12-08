package ai.openox.ox.client.features.conversation

import ai.openox.ox.client.ui.LocalOxColors
import ai.openox.ox.client.ui.OxSheet
import ai.openox.ox.client.ui.OxSpacing
import ai.openox.ox.client.ui.pressable
import ai.openox.ox.diagnostics.OxLog
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.Description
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
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.PathEffect
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp

/** A dashed chip naming a skill the agent created or changed, opening its details, as iOS ConversationSkillRow. */
@Composable
fun ConversationSkillRow(skill: SkillSummary, accessibilityIdentifier: String) {
    var presented by remember { mutableStateOf(false) }
    val muted = LocalOxColors.current.muted
    Row(
        modifier = Modifier
            .heightIn(min = OxSpacing.touch)
            .pressable({ presented = true }, enabled = true)
            .semantics(mergeDescendants = true) { contentDescription = "/${skill.name}" }
            .testTag(accessibilityIdentifier),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Row(
            modifier = Modifier.dashedChipOutline(muted).padding(start = 8.dp, end = 10.dp, top = 6.dp, bottom = 6.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            Icon(Icons.Outlined.Description, null, tint = muted, modifier = Modifier.size(16.dp))
            Text("/${skill.name}", style = MaterialTheme.typography.labelMedium, color = muted, maxLines = 1, overflow = TextOverflow.MiddleEllipsis,
                modifier = Modifier.widthIn(max = 240.dp))
        }
    }
    if (presented) ConversationSkillDetails(skill) { presented = false }
}

/** A skill's description and instructions, as iOS ConversationSkillDetails. */
@Composable
fun ConversationSkillDetails(skill: SkillSummary, onDismiss: () -> Unit) {
    val identifier = "conversation.skillDetails.${skill.id}"
    LaunchedEffect(skill.id) { OxLog.info("ConversationSkillDetails", "action" to "opened", "name" to skill.name, "owner" to skill.ownerId) }
    OxSheet(onDismiss, skill.name, identifier) {
        Column(
            Modifier.fillMaxWidth().verticalScroll(rememberScrollState()).navigationBarsPadding().padding(OxSpacing.lg),
            verticalArrangement = Arrangement.spacedBy(OxSpacing.lg),
        ) {
            if (skill.description.isNotEmpty()) Text(skill.description, style = MaterialTheme.typography.bodyLarge, color = LocalOxColors.current.muted)
            if (skill.instructions.isNotEmpty()) OxMarkdown(skill.instructions, "$identifier.instructions")
        }
    }
}

internal fun Modifier.dashedChipOutline(color: Color): Modifier = drawBehind {
    val radius = 10.dp.toPx()
    drawRoundRect(
        color = color.copy(alpha = 0.6f),
        cornerRadius = CornerRadius(radius, radius),
        style = Stroke(width = 1.dp.toPx(), pathEffect = PathEffect.dashPathEffect(floatArrayOf(4.dp.toPx(), 3.dp.toPx()))),
    )
}

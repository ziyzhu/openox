package ai.openox.ox.client.features.conversation

import ai.openox.ox.R
import ai.openox.ox.android.remote.PendingPrompt
import ai.openox.ox.client.ui.ChipButton
import ai.openox.ox.client.ui.ChipStyle
import ai.openox.ox.client.ui.LocalOxColors
import ai.openox.ox.client.ui.OxSpacing
import ai.openox.ox.client.ui.glass
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.MaterialTheme
import androidx.compose.foundation.text.input.TextFieldLineLimits
import androidx.compose.foundation.text.input.TextFieldState
import androidx.compose.material3.OutlinedSecureTextField
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.remember
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalUriHandler
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive

@Composable
fun UserInputRequestCard(prompt: PendingPrompt, onAnswer: (String) -> Unit, modifier: Modifier = Modifier) {
    val states = remember(prompt.id) { prompt.fields.associate { field -> field.name to TextFieldState(field.prefill.orEmpty()) } }
    val uri = LocalUriHandler.current
    val complete = prompt.fields.all { field -> states.getValue(field.name).text.toString().let { it.isNotBlank() && '\n' !in it } }
    val saves = prompt.fields.any { it.secure }
    Column(
        modifier = modifier
            .fillMaxWidth()
            .padding(horizontal = OxSpacing.md, vertical = OxSpacing.sm)
            .glass(RoundedCornerShape(18.dp))
            .padding(OxSpacing.lg)
            .testTag("user-input-card"),
        verticalArrangement = Arrangement.spacedBy(OxSpacing.md),
    ) {
        Text(prompt.prompt, style = MaterialTheme.typography.titleMedium)
        prompt.fields.forEach { field ->
            val modifier = Modifier.fillMaxWidth().testTag("user-input-field-${field.name}")
            if (field.secure) {
                OutlinedSecureTextField(state = states.getValue(field.name), label = { Text(field.label) }, modifier = modifier)
            } else {
                OutlinedTextField(state = states.getValue(field.name), label = { Text(field.label) }, lineLimits = TextFieldLineLimits.SingleLine, modifier = modifier)
            }
        }
        prompt.link?.let { link ->
            Text(
                link.label,
                style = MaterialTheme.typography.bodyMedium,
                color = MaterialTheme.colorScheme.primary,
                modifier = Modifier.clickable { uri.openUri(link.url) }.padding(vertical = OxSpacing.xs).testTag("user-input-link"),
            )
        }
        Row(horizontalArrangement = Arrangement.spacedBy(OxSpacing.sm)) {
            ChipButton(
                text = stringResource(R.string.cancel),
                tag = "user-input-cancel",
                style = ChipStyle.Secondary,
                height = 44.dp,
                fill = true,
                modifier = Modifier.weight(1f),
            ) { onAnswer(CANCELLED) }
            ChipButton(
                text = stringResource(if (saves) R.string.save else R.string.submit),
                tag = "user-input-submit",
                style = if (complete) ChipStyle.Primary else ChipStyle.Secondary,
                height = 44.dp,
                fill = true,
                modifier = Modifier.weight(1f),
            ) {
                if (complete) onAnswer(JsonObject(prompt.fields.associate { it.name to JsonPrimitive(states.getValue(it.name).text.toString().trim()) }).toString())
            }
        }
        if (saves) Text(stringResource(R.string.user_input_secure_detail), style = MaterialTheme.typography.bodySmall, color = LocalOxColors.current.secondary)
    }
}

private const val CANCELLED = "Cancelled"

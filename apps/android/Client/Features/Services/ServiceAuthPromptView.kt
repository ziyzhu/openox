package ai.openox.ox.client.features.services

import ai.openox.ox.R
import ai.openox.ox.client.ui.ChipButton
import ai.openox.ox.client.ui.ChipStyle
import ai.openox.ox.client.ui.OxSpacing
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp

@Composable
fun ServiceHandoffActions(cancelAccessibilityIdentifier: String, doneAccessibilityIdentifier: String, cancel: () -> Unit, done: (() -> Unit)?, modifier: Modifier = Modifier) {
    Row(modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(OxSpacing.sm)) {
        ChipButton(stringResource(R.string.cancel), cancelAccessibilityIdentifier, Modifier.weight(1f), height = 44.dp, fill = true, onClick = cancel)
        ChipButton(
            stringResource(R.string.browser_done), doneAccessibilityIdentifier, Modifier.weight(1f),
            style = ChipStyle.Primary, enabled = done != null, height = 44.dp, fill = true,
        ) { done?.invoke() }
    }
}

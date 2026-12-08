package ai.openox.ox.client.ui

import ai.openox.ox.R
import androidx.compose.foundation.layout.size
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Close
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp

/** The plain close button at the leading edge of a sheet, as iOS SheetDismissToolbarButton. */
@Composable
fun SheetDismissToolbarButton(accessibilityIdentifier: String, action: () -> Unit) {
    IconButton(onClick = action, modifier = Modifier.size(OxSpacing.touch).testTag(accessibilityIdentifier)) {
        Icon(Icons.Filled.Close, stringResource(R.string.close), tint = LocalOxColors.current.muted, modifier = Modifier.size(20.dp))
    }
}

package ai.openox.ox.client.ui

import ai.openox.ox.R
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import kotlin.time.Duration.Companion.milliseconds

/** A centered loader with a label revealed after a short delay, as iOS ContentLoadingView. */
@Composable
fun ContentLoadingView(label: String, modifier: Modifier = Modifier) {
    Column(
        modifier = modifier.fillMaxSize().clearAndSetSemantics { contentDescription = label },
        verticalArrangement = Arrangement.spacedBy(OxSpacing.sm, Alignment.CenterVertically),
        horizontalAlignment = Alignment.CenterHorizontally,
    ) {
        CellularAutomatonLoader()
        Text(label, style = MaterialTheme.typography.bodySmall, color = LocalOxColors.current.muted, modifier = Modifier.revealed(700.milliseconds))
    }
}

/** The inline "Loading services…" status, as iOS MonoRepositoryLoadingStatus. */
@Composable
fun MonoRepositoryLoadingStatus(accessibilityIdentifier: String, minHeight: Dp = 52.dp, secondaryColor: Color = LocalOxColors.current.muted) {
    val label = stringResource(R.string.services_loading)
    Row(
        modifier = Modifier.fillMaxWidth().heightIn(min = minHeight).clearAndSetSemantics { contentDescription = label }.testTag(accessibilityIdentifier),
        horizontalArrangement = Arrangement.spacedBy(OxSpacing.sm, Alignment.CenterHorizontally),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        CellularAutomatonLoader(size = 12.dp, tint = secondaryColor)
        Text(label, style = MaterialTheme.typography.bodySmall, color = secondaryColor)
    }
}

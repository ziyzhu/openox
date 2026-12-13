package ai.openox.ox.client.features.services

import ai.openox.ox.R
import ai.openox.ox.android.remote.ServiceRow
import ai.openox.ox.client.ui.GlassCircleButton
import ai.openox.ox.client.ui.LocalOxColors
import ai.openox.ox.client.ui.OxSpacing
import ai.openox.ox.client.ui.HostedWebView
import ai.openox.ox.runtime.services.web.BrowserSession
import androidx.compose.animation.animateContentSize
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.aspectRatio
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Close
import androidx.compose.material.icons.filled.OpenInFull
import androidx.compose.material.icons.outlined.Language
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp

class LivePageCard {
    sealed interface Placeholder {
        val message: String
        data class Progress(override val message: String) : Placeholder
        data class Unavailable(override val message: String) : Placeholder
        data class Invitation(override val message: String) : Placeholder
    }
}

@Composable
fun LivePageCard(
    service: ServiceRow?, title: String, subtitle: String, placeholder: LivePageCard.Placeholder,
    accessibilityIdentifier: String, expandAccessibilityIdentifier: String, cancelAccessibilityIdentifier: String = "",
    mount: BrowserSession? = null, isCollapsed: Boolean = false, isPresented: Boolean = false,
    activate: (() -> Unit)? = null, expand: (() -> Unit)? = null, cancel: (() -> Unit)? = null,
) {
    Surface(shape = RoundedCornerShape(18.dp), border = androidx.compose.foundation.BorderStroke(1.dp, LocalOxColors.current.muted.copy(alpha = 0.18f))) {
        Column(Modifier.animateContentSize()) {
            Row(Modifier.fillMaxWidth().clickable(enabled = activate != null) { activate?.invoke() }.padding(OxSpacing.md), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(OxSpacing.md)) {
                if (service != null) ServiceAvatar(service.title, service.favicon, 34.dp, shape = RoundedCornerShape(8.dp))
                else Icon(Icons.Outlined.Language, null)
                Column(Modifier.weight(1f)) {
                    Text(title, style = MaterialTheme.typography.labelLarge, maxLines = 1, overflow = TextOverflow.Ellipsis, modifier = Modifier.testTag(accessibilityIdentifier))
                    Text(subtitle, style = MaterialTheme.typography.bodySmall, maxLines = 2, color = LocalOxColors.current.muted)
                }
                expand?.let { GlassCircleButton(Icons.Filled.OpenInFull, stringResource(R.string.view_live_page), expandAccessibilityIdentifier, onClick = it) }
                cancel?.let { GlassCircleButton(Icons.Filled.Close, stringResource(R.string.cancel), cancelAccessibilityIdentifier, onClick = it) }
            }
            if (!isCollapsed) {
                HorizontalDivider()
                if (mount != null && !isPresented) HostedWebView(mount.view, mount.context, Modifier.fillMaxWidth().aspectRatio(1f))
                else Column(
                    Modifier.fillMaxWidth().height(220.dp).clickable(enabled = activate != null) { activate?.invoke() }.padding(horizontal = OxSpacing.xl),
                    horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.spacedBy(OxSpacing.md, Alignment.CenterVertically),
                ) {
                    when (placeholder) {
                        is LivePageCard.Placeholder.Progress -> CircularProgressIndicator()
                        is LivePageCard.Placeholder.Unavailable -> Icon(Icons.Outlined.Language, null)
                        is LivePageCard.Placeholder.Invitation -> Icon(Icons.Filled.OpenInFull, null)
                    }
                    Text(placeholder.message, style = MaterialTheme.typography.bodySmall, textAlign = TextAlign.Center, color = LocalOxColors.current.muted)
                }
            }
        }
    }
}

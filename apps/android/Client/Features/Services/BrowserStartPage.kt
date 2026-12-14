package ai.openox.ox.client.features.services

import ai.openox.ox.R
import ai.openox.ox.android.remote.ServiceRow
import ai.openox.ox.client.ui.OxSpacing
import ai.openox.ox.runtime.services.string
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.grid.GridCells
import androidx.compose.foundation.lazy.grid.LazyVerticalGrid
import androidx.compose.foundation.lazy.grid.items
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull

@Composable
fun BrowserStartPage(services: List<ServiceRow> = LocalServiceRows.current, open: (String) -> Unit) {
    val websites = services.mapNotNull { service ->
        service.manifest?.string("baseUrl")?.toHttpUrlOrNull()?.let { service to it }
    }.sortedWith(compareBy({ ServiceListOrder.rank(it.first.domain) }, { it.first.title.lowercase() }))
    if (websites.isEmpty()) {
        Column(Modifier.fillMaxSize().testTag("serviceBrowser.startPageEmpty"), horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.Center) {
            Text(stringResource(R.string.browser_no_websites), style = MaterialTheme.typography.titleLarge)
            Text(stringResource(R.string.browser_enter_address), modifier = Modifier.padding(OxSpacing.md))
        }
    } else {
        LazyVerticalGrid(
            GridCells.Adaptive(76.dp), modifier = Modifier.fillMaxSize().testTag("serviceBrowser.startPage"),
            contentPadding = PaddingValues(horizontal = 20.dp, vertical = OxSpacing.lg),
            horizontalArrangement = Arrangement.spacedBy(OxSpacing.md), verticalArrangement = Arrangement.spacedBy(OxSpacing.lg),
        ) {
            items(websites, key = { it.first.domain }) { (service, url) ->
                Column(
                    Modifier.fillMaxWidth().clickable { open(url.toString()) }.testTag("serviceBrowser.startPage.${service.domain}")
                        .semantics { contentDescription = "${service.title}, ${url.host}" },
                    horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.spacedBy(OxSpacing.xs),
                ) {
                    ServiceAvatar(service.title, service.favicon, 56.dp, shape = RoundedCornerShape(12.dp))
                    Text(service.title, style = MaterialTheme.typography.bodySmall, maxLines = 1, overflow = TextOverflow.Ellipsis)
                }
            }
        }
    }
}

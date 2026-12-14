package ai.openox.ox.client.features.services

import ai.openox.ox.R
import ai.openox.ox.client.ui.OxSpacing
import ai.openox.ox.client.ui.glass
import androidx.compose.foundation.shape.CircleShape
import ai.openox.ox.runtime.services.web.BrowserDownloads
import ai.openox.ox.runtime.services.web.BrowserPages
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Close
import androidx.compose.material.icons.filled.Download
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle

@Composable
fun BrowserDownloadsBar(pages: BrowserPages, pageID: String) {
    val activity by pages.downloadActivity.collectAsStateWithLifecycle()
    val items = activity[pageID].orEmpty()
    if (items.isEmpty()) return
    Column(Modifier.padding(horizontal = 20.dp, vertical = OxSpacing.sm)) {
        items.forEach { item -> androidx.compose.runtime.key(item.id) { BrowserDownloadRow(item) { pages.cancelDownload(item) } } }
    }
}

@Composable
private fun BrowserDownloadRow(item: BrowserDownloads.Item, cancel: () -> Unit) {
    val progress by item.progress.collectAsStateWithLifecycle()
    val label = stringResource(R.string.browser_downloading, item.name)
    Row(modifier = Modifier.fillMaxWidth().glass(CircleShape).padding(start = OxSpacing.md), verticalAlignment = Alignment.CenterVertically) {
        Icon(Icons.Filled.Download, null, modifier = Modifier.size(20.dp))
        Column(Modifier.weight(1f).padding(horizontal = OxSpacing.sm)) {
            Text(item.name, style = MaterialTheme.typography.labelMedium, maxLines = 1, overflow = TextOverflow.MiddleEllipsis)
            val indicator = Modifier.fillMaxWidth().semantics { contentDescription = label }.testTag("browser.download.${item.id}")
            progress?.let { LinearProgressIndicator(progress = { it }, modifier = indicator) } ?: LinearProgressIndicator(modifier = indicator)
        }
        IconButton(onClick = cancel, modifier = Modifier.testTag("browser.download.cancel.${item.id}")) {
            Icon(Icons.Filled.Close, stringResource(R.string.browser_cancel_download))
        }
    }
}


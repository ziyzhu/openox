package ai.openox.ox.client.ui

import ai.openox.ox.R
import ai.openox.ox.runtime.services.web.BrowserDownloads
import ai.openox.ox.runtime.services.web.BrowserPages
import ai.openox.ox.runtime.services.web.WebPagePopups
import android.webkit.WebView
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.size
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.material.icons.automirrored.filled.ArrowForward
import androidx.compose.material.icons.filled.Close
import androidx.compose.material.icons.filled.Download
import androidx.compose.material.icons.filled.Refresh
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.ui.unit.dp
import android.view.ViewGroup
import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.systemBarsPadding
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.SideEffect
import androidx.compose.runtime.getValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.ExperimentalComposeUiApi
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalView
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.testTagsAsResourceId
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.viewinterop.AndroidView
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import androidx.compose.ui.window.DialogWindowProvider
import androidx.core.view.WindowCompat
import androidx.lifecycle.compose.collectAsStateWithLifecycle

@OptIn(ExperimentalComposeUiApi::class)
@Composable
fun BrowserOverlay() {
    val pages = BrowserPages.get(LocalContext.current)
    val presentation by pages.presentation.collectAsStateWithLifecycle()
    val activity by pages.downloadActivity.collectAsStateWithLifecycle()
    val popups by pages.popupWindows.collectAsStateWithLifecycle()
    val shown = presentation ?: return
    Dialog(onDismissRequest = shown::cancel, properties = DialogProperties(usePlatformDefaultWidth = false, decorFitsSystemWindows = false)) {
        SystemBarAppearance()
        Surface(modifier = Modifier.fillMaxSize().semantics { testTagsAsResourceId = true }.testTag("browser.page"), color = MaterialTheme.colorScheme.background) {
            Column(Modifier.systemBarsPadding().imePadding()) {
                Row(modifier = Modifier.fillMaxWidth().padding(horizontal = OxSpacing.sm), verticalAlignment = Alignment.CenterVertically) {
                    TextButton(onClick = shown::cancel, modifier = Modifier.testTag("browser.cancel")) { Text(stringResource(R.string.cancel)) }
                    Text(
                        shown.navigationTitle,
                        style = MaterialTheme.typography.titleSmall,
                        textAlign = TextAlign.Center,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                        modifier = Modifier.weight(1f).testTag("browser.host"),
                    )
                    TextButton(onClick = shown::dismissPresentation, modifier = Modifier.testTag("serviceHandoff.done")) { Text(stringResource(R.string.browser_done)) }
                }
                activity[shown.servicePageID].orEmpty().forEach { item -> BrowserDownloadRow(item) { pages.cancelDownload(item) } }
                Box(Modifier.weight(1f).fillMaxWidth()) {
                    HostedWebView(shown.view, shown.context, Modifier.fillMaxSize())
                }
                Row(modifier = Modifier.fillMaxWidth().padding(horizontal = OxSpacing.sm), verticalAlignment = Alignment.CenterVertically) {
                    IconButton(onClick = shown::goBack, modifier = Modifier.testTag("serviceHandoff.back")) {
                        Icon(Icons.AutoMirrored.Filled.ArrowBack, stringResource(R.string.back))
                    }
                    IconButton(onClick = shown::goForward, modifier = Modifier.testTag("serviceHandoff.forward")) {
                        Icon(Icons.AutoMirrored.Filled.ArrowForward, stringResource(R.string.browser_forward))
                    }
                    Spacer(Modifier.weight(1f))
                    IconButton(onClick = shown::reload, modifier = Modifier.testTag("serviceBrowser.reloadOrStop")) {
                        Icon(Icons.Filled.Refresh, stringResource(R.string.service_reload))
                    }
                }
            }
        }
        popups.lastOrNull { it.opener == shown.servicePageID }?.let { popup -> WebPagePopupWindow(popup) { pages.closePopup(popup) } }
    }
}

@Composable
private fun WebPagePopupWindow(popup: WebPagePopups.Popup, close: () -> Unit) {
    Dialog(onDismissRequest = close, properties = DialogProperties(usePlatformDefaultWidth = false, decorFitsSystemWindows = false)) {
        SystemBarAppearance()
        Surface(modifier = Modifier.fillMaxSize().semantics { testTagsAsResourceId = true }, color = MaterialTheme.colorScheme.background) {
            Column(Modifier.systemBarsPadding().imePadding()) {
                Row(modifier = Modifier.fillMaxWidth().padding(horizontal = OxSpacing.sm), verticalAlignment = Alignment.CenterVertically) {
                    IconButton(onClick = close, modifier = Modifier.testTag("webPagePopup.close")) { Icon(Icons.Filled.Close, stringResource(R.string.close)) }
                }
                HostedWebView(popup.view, popup.context, Modifier.weight(1f).fillMaxWidth().testTag("webPagePopup.page"))
            }
        }
    }
}

@Composable
private fun BrowserDownloadRow(item: BrowserDownloads.Item, cancel: () -> Unit) {
    val progress by item.progress.collectAsStateWithLifecycle()
    val label = stringResource(R.string.browser_downloading, item.name)
    Row(modifier = Modifier.fillMaxWidth().padding(horizontal = OxSpacing.md, vertical = OxSpacing.xs), verticalAlignment = Alignment.CenterVertically) {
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

@Composable
private fun HostedWebView(view: WebView, context: android.content.MutableContextWrapper, modifier: Modifier) {
    AndroidView(
        factory = { host ->
            context.baseContext = host
            (view.parent as? ViewGroup)?.removeView(view)
            view
        },
        modifier = modifier,
    )
}

@Composable
private fun SystemBarAppearance() {
    val view = LocalView.current
    val dark = isSystemInDarkTheme()
    SideEffect {
        (view.parent as? DialogWindowProvider)?.window?.let { window ->
            WindowCompat.getInsetsController(window, view).apply {
                isAppearanceLightStatusBars = !dark
                isAppearanceLightNavigationBars = !dark
            }
        }
    }
}

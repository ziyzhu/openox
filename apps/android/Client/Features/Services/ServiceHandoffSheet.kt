package ai.openox.ox.client.features.services

import ai.openox.ox.R
import ai.openox.ox.client.ui.HostedWebView
import ai.openox.ox.client.ui.OxSpacing
import ai.openox.ox.diagnostics.OxLog
import ai.openox.ox.runtime.services.web.BrowserPages
import ai.openox.ox.runtime.services.web.ServiceHandoffSession
import ai.openox.ox.runtime.services.web.WebPagePopups
import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.systemBarsPadding
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Close
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.SideEffect
import androidx.compose.runtime.getValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.ExperimentalComposeUiApi
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalView
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.testTagsAsResourceId
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import androidx.compose.ui.window.DialogWindowProvider
import androidx.core.view.WindowCompat
import androidx.lifecycle.compose.collectAsStateWithLifecycle

@Composable
fun AppPresentations() {
    val pages = BrowserPages.get(LocalContext.current)
    val presentation by pages.presentation.collectAsStateWithLifecycle()
    presentation?.let { ServiceSessionSheetView(pages, it) }
}

@OptIn(ExperimentalComposeUiApi::class)
@Composable
private fun ServiceSessionSheetView(pages: BrowserPages, session: ServiceHandoffSession) {
    val popups by pages.popupWindows.collectAsStateWithLifecycle()
    DisposableEffect(session) {
        OxLog.info("ServiceSessionSheet.visible", "domain" to session.serviceDomain, "page" to session.servicePageID)
        onDispose { OxLog.info("ServiceSessionSheet.hidden", "domain" to session.serviceDomain, "page" to session.servicePageID) }
    }
    Dialog(onDismissRequest = session::cancel, properties = DialogProperties(usePlatformDefaultWidth = false, decorFitsSystemWindows = false)) {
        SystemBarAppearance()
        Surface(modifier = Modifier.fillMaxSize().semantics { testTagsAsResourceId = true }.testTag("browser.page"), color = MaterialTheme.colorScheme.background) {
            Column(Modifier.systemBarsPadding().imePadding()) {
                ServicePageInspector(
                    service = ai.openox.ox.android.remote.ServiceRow(session.serviceDomain, session.title, "ready", "unknown"),
                    pageID = session.servicePageID,
                    handoff = session,
                    dismiss = session::cancel,
                )
            }
        }
        popups.lastOrNull { it.opener == session.servicePageID }?.let { popup -> WebPagePopupWindow(popup) { pages.closePopup(popup) } }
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
internal fun SystemBarAppearance() {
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

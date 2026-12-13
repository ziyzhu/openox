package ai.openox.ox.client.features.services

import ai.openox.ox.client.ui.OxSpacing
import ai.openox.ox.client.ui.WebBrowserView
import ai.openox.ox.diagnostics.OxLog
import ai.openox.ox.runtime.services.web.BrowserPages
import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.systemBarsPadding
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.SideEffect
import androidx.compose.runtime.getValue
import androidx.compose.ui.ExperimentalComposeUiApi
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalView
import androidx.compose.ui.platform.testTag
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
    presentation?.let { ServiceSessionSheetView(it) }
}

@OptIn(ExperimentalComposeUiApi::class)
@Composable
private fun ServiceSessionSheetView(session: BrowserPages.Presentation) {
    DisposableEffect(session) {
        OxLog.info("ServiceSessionSheet.visible", "domain" to session.host, "page" to session.pageId)
        onDispose { OxLog.info("ServiceSessionSheet.hidden", "domain" to session.host, "page" to session.pageId) }
    }
    Dialog(onDismissRequest = { session.finish(false) }, properties = DialogProperties(usePlatformDefaultWidth = false, decorFitsSystemWindows = false)) {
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
        Surface(modifier = Modifier.fillMaxSize().semantics { testTagsAsResourceId = true }.testTag("browser.page"), color = MaterialTheme.colorScheme.background) {
            Column(Modifier.systemBarsPadding().imePadding()) {
                WebBrowserView(session.view, session.context, session.host, "serviceHandoff.close" to { session.finish(false) }, Modifier.weight(1f))
                ServiceHandoffActions(
                    cancelAccessibilityIdentifier = "serviceHandoff.cancel",
                    doneAccessibilityIdentifier = "serviceHandoff.done",
                    cancel = { session.finish(false) },
                    done = { session.finish(true) },
                    modifier = Modifier.padding(OxSpacing.md),
                )
            }
        }
    }
}

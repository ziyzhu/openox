package ai.openox.ox.client.features.services

import ai.openox.ox.R
import android.view.ViewGroup
import ai.openox.ox.android.remote.ServiceRow
import ai.openox.ox.client.ui.CellularAutomatonLoader
import ai.openox.ox.client.ui.OxSpacing
import ai.openox.ox.client.ui.WebBrowserAddress
import ai.openox.ox.client.ui.WebBrowserMenu
import ai.openox.ox.client.ui.WebBrowserMode
import ai.openox.ox.client.ui.WebBrowserNavigation
import ai.openox.ox.client.ui.WebBrowserPageState
import android.content.Intent
import androidx.core.net.toUri
import ai.openox.ox.client.ui.WebBrowserView
import ai.openox.ox.diagnostics.OxLog
import ai.openox.ox.runtime.services.string
import ai.openox.ox.runtime.services.web.BrowserNavigation
import ai.openox.ox.runtime.services.web.BrowserPages
import ai.openox.ox.runtime.services.web.BrowserSession
import ai.openox.ox.runtime.services.web.ServiceHandoffSession
import ai.openox.ox.runtime.services.web.inspectionPage
import ai.openox.ox.runtime.services.web.goBack
import ai.openox.ox.runtime.services.web.goForward
import ai.openox.ox.runtime.services.web.navigate
import ai.openox.ox.runtime.services.web.reload
import ai.openox.ox.client.automation.automation
import ai.openox.ox.client.ui.GlassCircleButton
import ai.openox.ox.client.ui.LocalOxColors
import ai.openox.ox.client.ui.SystemBarAppearance
import ai.openox.ox.client.ui.glass
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.systemBarsPadding
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.input.TextFieldLineLimits
import androidx.compose.foundation.text.input.clearText
import androidx.compose.foundation.text.input.rememberTextFieldState
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Cancel
import androidx.compose.material.icons.filled.Close
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.ui.Alignment
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardCapitalization
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.unit.dp
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.awaitCancellation
import kotlinx.coroutines.launch
import java.util.concurrent.atomic.AtomicInteger

private val inspectorOwners = AtomicInteger(Int.MIN_VALUE)

private sealed interface InspectorState {
    data object Loading : InspectorState
    data object Start : InspectorState
    data class Ready(val page: BrowserSession) : InspectorState
    data class Failed(val message: String) : InspectorState
}

@Composable
fun ServicePageInspector(
    service: ServiceRow, browserSessionID: String? = null, pageID: String? = null,
    handoff: ServiceHandoffSession? = null, dismiss: () -> Unit,
) {
    val context = LocalContext.current
    val pages = BrowserPages.get(context)
    val scope = rememberCoroutineScope()
    val owner = remember(service.domain, browserSessionID) { browserSessionID?.toIntOrNull() ?: inspectorOwners.incrementAndGet() }
    val unavailableMessage = stringResource(R.string.page_unavailable)
    val blockedMessage = stringResource(R.string.browser_address_blocked)
    var navigationError by remember { mutableStateOf<String?>(null) }
    fun navigate(operation: suspend () -> Unit) {
        scope.launch {
            try {
                operation()
            } catch (error: CancellationException) {
                throw error
            } catch (error: Exception) {
                OxLog.error("ServicePageInspector.navigate failed", error, "domain" to service.domain)
                navigationError = error.message.orEmpty()
            }
        }
    }
    navigationError?.let { message ->
        AlertDialog(
            onDismissRequest = { navigationError = null },
            title = { Text(stringResource(R.string.browser_load_failed)) }, text = { Text(message) },
            confirmButton = { TextButton(onClick = { navigationError = null }) { Text(stringResource(R.string.ok)) } },
        )
    }
    var destination by remember(service.domain, pageID) { mutableStateOf(service.manifest?.string("baseUrl")) }
    var address by remember(destination) { mutableStateOf(destination.orEmpty()) }
    var userHost by remember(service.domain, pageID) { mutableStateOf<String?>(null) }
    fun open(url: String) {
        userHost = BrowserNavigation.userHost(url)
        destination = url
    }
    var state by remember(service.domain, pageID) { mutableStateOf<InspectorState>(InspectorState.Loading) }
    LaunchedEffect(service.domain, browserSessionID, pageID, destination) {
        var owned: BrowserSession? = null
        var attached: BrowserSession? = null
        state = InspectorState.Loading
        try {
            val existing = handoff?.servicePage ?: pageID?.let { id -> pages.store.sessions.firstOrNull { it.id == id && it.isOpen } }
                ?: pages.store.sessions.lastOrNull { it.isOpen && it.usesService(service.domain) && (browserSessionID == null || it.scopeID.toString() == browserSessionID) }
            val page = if (existing != null) existing else {
                if (pageID != null) error(unavailableMessage)
                val url = destination
                if (url == null) {
                    state = InspectorState.Start
                    awaitCancellation()
                }
                val result = pages.open(owner, url, userHost = userHost)
                pages.store.sessions.first { it.id == result.string("pageId") }.also { owned = it }
            }
            attached = page
            pages.inspectionPage(page.scopeID, page.id)
            state = InspectorState.Ready(page)
            address = page.url.orEmpty()
            OxLog.info("ServicePageInspector.show", "domain" to service.domain, "session" to page.logLabel)
            awaitCancellation()
        } catch (error: CancellationException) {
            throw error
        } catch (error: Exception) {
            OxLog.error("ServicePageInspector.attach failed", error, "domain" to service.domain)
            state = InspectorState.Failed(error.message.orEmpty())
        } finally {
            attached?.let { page ->
                (page.view.parent as? ViewGroup)?.removeView(page.view)
                page.context.baseContext = pages.application
            }
            owned?.let { pages.close(it) }
            OxLog.info("ServicePageInspector.close", "domain" to service.domain)
        }
    }
    Column(Modifier.fillMaxSize()) {
        when (val current = state) {
            is InspectorState.Ready -> {
                val chrome by current.page.chrome.collectAsStateWithLifecycle()
                WebBrowserView(
                    current.page.view, current.page.context,
                    state = WebBrowserPageState(chrome.url, chrome.isLoading, chrome.progress, chrome.canGoBack, chrome.canGoForward),
                    mode = if (handoff != null) WebBrowserMode.Handoff else WebBrowserMode.Inspection,
                    fallbackHost = service.domain,
                    close = "serviceInspector.close" to dismiss,
                    navigation = WebBrowserNavigation(
                        { navigate { if (handoff != null) handoff.goBack() else pages.goBack(current.page) } },
                        { navigate { if (handoff != null) handoff.goForward() else pages.goForward(current.page) } },
                        { if (current.page.isLoading) current.page.view.stopLoading() else navigate { if (handoff != null) handoff.reload() else pages.reload(current.page) } },
                    ),
                    navigate = { url ->
                        navigate {
                            val destination = pages.destination(url, current.page.userHost).toString()
                            if (handoff != null) {
                                check(handoff.navigate(destination)) { blockedMessage }
                            } else pages.navigate(current.page, destination)
                        }
                    },
                    menu = WebBrowserMenu(
                        share = { url -> context.startActivity(Intent.createChooser(Intent(Intent.ACTION_SEND).setType("text/plain").putExtra(Intent.EXTRA_TEXT, url), null).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)) },
                        openExternally = { url -> context.startActivity(Intent(Intent.ACTION_VIEW, url.toUri()).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)) },
                    ),
                    modifier = Modifier.weight(1f),
                    overlay = { BrowserDownloadsBar(pages, current.page.id) },
                )
            }
            InspectorState.Start -> {
                Column(Modifier.weight(1f)) { BrowserStartPage(open = ::open) }
                InspectorAddressBar(address, { address = it; open(it) }, dismiss)
            }
            InspectorState.Loading -> CellularAutomatonLoader()
            is InspectorState.Failed -> {
                Text(current.message, modifier = Modifier.padding(OxSpacing.md))
                TextButton(onClick = dismiss, modifier = Modifier.testTag("serviceInspector.close")) { Text(stringResource(R.string.close)) }
            }
        }
        val phase = handoff?.phase?.collectAsStateWithLifecycle()?.value
        if (phase == ServiceHandoffSession.Phase.Running) {
            ServiceHandoffActions("serviceHandoff.cancel", "serviceHandoff.done", { handoff.cancel(); dismiss() }, { handoff.dismissPresentation(); dismiss() }, Modifier.padding(OxSpacing.md))
        }
    }
}

@Composable
private fun InspectorAddressBar(initial: String, navigate: (String) -> Unit, close: () -> Unit) {
    val colors = LocalOxColors.current
    val field = rememberTextFieldState(initial)
    val address = field.text.toString()
    val label = stringResource(R.string.browser_website_address)
    Row(
        Modifier.fillMaxWidth().padding(start = 20.dp, end = 20.dp, top = OxSpacing.sm, bottom = OxSpacing.sm),
        horizontalArrangement = Arrangement.spacedBy(OxSpacing.sm),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Row(
            Modifier.weight(1f).height(48.dp).glass(CircleShape).padding(start = OxSpacing.lg, end = OxSpacing.xs),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Box(Modifier.weight(1f), contentAlignment = Alignment.CenterStart) {
                if (address.isEmpty()) Text(label, style = MaterialTheme.typography.bodyLarge, color = colors.muted, maxLines = 1)
                BasicTextField(
                    state = field,
                    lineLimits = TextFieldLineLimits.SingleLine,
                    textStyle = MaterialTheme.typography.bodyLarge.copy(color = MaterialTheme.colorScheme.onSurface),
                    cursorBrush = SolidColor(MaterialTheme.colorScheme.primary),
                    keyboardOptions = KeyboardOptions(capitalization = KeyboardCapitalization.None, autoCorrectEnabled = false, keyboardType = KeyboardType.Uri, imeAction = ImeAction.Go),
                    onKeyboardAction = {
                        val url = WebBrowserAddress.url(address)
                        if (url == null) OxLog.warning("ServicePageInspector.address rejected", null, "reason" to "invalid") else navigate(url)
                    },
                    modifier = Modifier.fillMaxWidth().semantics { contentDescription = label }.testTag("serviceInspector.address"),
                )
            }
            if (address.isNotEmpty()) {
                IconButton(onClick = { field.clearText() }, modifier = Modifier.size(40.dp).testTag("serviceBrowser.clearAddress")) {
                    Icon(Icons.Filled.Cancel, stringResource(R.string.browser_clear_address), tint = colors.muted, modifier = Modifier.size(18.dp))
                }
            }
        }
        GlassCircleButton(Icons.Filled.Close, stringResource(R.string.close), "serviceInspector.close", Modifier.size(48.dp), onClick = close)
    }
}

@Composable
fun ServicePageInspectorDialog(dismiss: () -> Unit, content: @Composable () -> Unit) {
    Dialog(onDismissRequest = dismiss, properties = DialogProperties(usePlatformDefaultWidth = false, decorFitsSystemWindows = false)) {
        SystemBarAppearance()
        Surface(Modifier.fillMaxSize().automation()) {
            Column(Modifier.fillMaxSize().systemBarsPadding().imePadding()) { content() }
        }
    }
}

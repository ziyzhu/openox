package ai.openox.ox.client.features.services

import androidx.activity.compose.BackHandler
import ai.openox.ox.R
import ai.openox.ox.diagnostics.OxLog
import ai.openox.ox.client.ui.MessageRow
import ai.openox.ox.client.ui.SearchField
import ai.openox.ox.client.ui.SettingsGroup
import ai.openox.ox.client.ui.SettingsRow
import ai.openox.ox.client.ui.SettingsScaffold
import ai.openox.ox.runtime.services.string
import ai.openox.ox.android.remote.ServiceRow
import ai.openox.ox.runtime.services.ServiceMatch
import androidx.compose.foundation.text.input.rememberTextFieldState
import androidx.compose.material3.MaterialTheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.material3.Surface
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.Language
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.systemBarsPadding
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.delay

@Composable
fun ServicesPage(
    services: List<ServiceRow>,
    onLoad: () -> Unit,
    onReload: (ServiceRow) -> Unit,
    onRefreshAuth: (ServiceRow) -> Unit,
    search: (suspend (String) -> List<ServiceMatch>)?,
    onBack: () -> Unit,
) {
    var browser by remember { mutableStateOf(false) }
    if (browser) {
        Dialog(onDismissRequest = { browser = false }, properties = DialogProperties(usePlatformDefaultWidth = false)) {
            Surface(Modifier.fillMaxSize().systemBarsPadding()) {
                CompositionLocalProvider(LocalServiceRows provides services) {
                    ServicePageInspector(ServiceRow("browser", stringResource(R.string.browser_title), "ready", "notRequired"), dismiss = { browser = false })
                }
            }
        }
    }
    val field = rememberTextFieldState()
    val query = field.text.toString().trim()
    var results by remember { mutableStateOf<List<ServiceMatch>?>(null) }
    val currentSearch by rememberUpdatedState(search)
    var detail by remember { mutableStateOf<String?>(null) }
    LaunchedEffect(Unit) { onLoad() }
    LaunchedEffect(query, services) {
        val find = currentSearch
        if (query.isEmpty() || find == null) {
            results = null
            return@LaunchedEffect
        }
        delay(SEARCH_DEBOUNCE_MS)
        results = try {
            find(query)
        } catch (error: CancellationException) {
            throw error
        } catch (error: Exception) {
            OxLog.error("ServiceExplorer.search.failed", error, "chars" to query.length)
            null
        }
    }
    services.firstOrNull { it.domain == detail }?.let { service ->
        BackHandler { detail = null }
        ServiceDetailView(service, primaryAction = null, isAttached = false, onPrimaryAction = null,
            management = ServiceManagement(reload = { onReload(service) }, refreshAuth = { onRefreshAuth(service) })) { detail = null }
        return
    }
    SettingsScaffold(stringResource(R.string.services), "settings.servicesPage", onBack = onBack, action = {
        IconButton(onClick = { browser = true }, modifier = Modifier.testTag("serviceBrowser.open")) {
            Icon(Icons.Outlined.Language, stringResource(R.string.browser_title))
        }
    }) {
        SearchField(field, stringResource(R.string.search_services), "conversation.attach.search", inset = 0.dp, fill = MaterialTheme.colorScheme.surface)
        val byDomain = services.associateBy { it.domain }
        val rows = results?.mapNotNull { match -> byDomain[match.service.domain]?.let { it to match.matchedAction } }
            ?: services.filter { query.isEmpty() || it.title.contains(query, ignoreCase = true) || it.domain.contains(query, ignoreCase = true) }.map { it to null }
        SettingsGroup(null) {
            if (rows.isEmpty()) MessageRow(stringResource(R.string.services_empty))
            rows.forEach { (service, matchedAction) -> ServiceSettingsRow(service, matchedAction) { detail = service.domain } }
        }
    }
}

@Composable
private fun ServiceSettingsRow(service: ServiceRow, matchedAction: String?, onOpen: () -> Unit) {
    SettingsRow(null, service.title, subtitle = matchedAction ?: listOfNotNull(service.domain, signInLabel(service.signIn)).joinToString(" · "),
        tag = "settings.service.${service.domain}", leading = { ServiceAvatar(service.title, service.favicon, tint = service.tint) }, onClick = onOpen)
}

@Composable
private fun signInLabel(value: String): String? = when (value) {
    "signedIn", "authorized" -> stringResource(R.string.signed_in)
    "signedOut", "notAuthorized" -> stringResource(R.string.signed_out)
    else -> null
}

private const val SEARCH_DEBOUNCE_MS = 120L

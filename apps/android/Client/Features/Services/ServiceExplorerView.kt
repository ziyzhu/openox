package ai.openox.ox.client.features.services

import ai.openox.ox.R
import ai.openox.ox.diagnostics.OxLog
import ai.openox.ox.client.automation.automation
import ai.openox.ox.client.ui.MessageRow
import ai.openox.ox.client.ui.SearchField
import ai.openox.ox.client.ui.SettingsGroup
import ai.openox.ox.client.ui.SettingsRow
import ai.openox.ox.client.ui.SettingsScaffold
import ai.openox.ox.runtime.services.string
import ai.openox.ox.android.remote.ServiceRow
import ai.openox.ox.runtime.services.ServiceMatch
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.text.input.rememberTextFieldState
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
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
    val field = rememberTextFieldState()
    val query = field.text.toString().trim()
    var results by remember { mutableStateOf<List<ServiceMatch>?>(null) }
    val currentSearch by rememberUpdatedState(search)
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
    SettingsScaffold(stringResource(R.string.services), "settings.servicesPage", onBack = onBack) {
        SearchField(field, stringResource(R.string.search_services), "conversation.attach.search", inset = 0.dp, fill = MaterialTheme.colorScheme.surface)
        val byDomain = services.associateBy { it.domain }
        val rows = results?.mapNotNull { match -> byDomain[match.service.domain]?.let { it to match.matchedAction } }
            ?: services.filter { query.isEmpty() || it.title.contains(query, ignoreCase = true) || it.domain.contains(query, ignoreCase = true) }.map { it to null }
        SettingsGroup(null) {
            if (rows.isEmpty()) MessageRow(stringResource(R.string.services_empty))
            rows.forEach { (service, matchedAction) -> ServiceSettingsRow(service, matchedAction, onReload, onRefreshAuth) }
        }
    }
}

@Composable
private fun ServiceSettingsRow(service: ServiceRow, matchedAction: String?, onReload: (ServiceRow) -> Unit, onRefreshAuth: (ServiceRow) -> Unit) {
    var menu by remember { mutableStateOf(false) }
    Box {
        SettingsRow(null, service.title, subtitle = matchedAction ?: listOfNotNull(service.domain, signInLabel(service.signIn)).joinToString(" · "),
            tag = "settings.service.${service.domain}", leading = { ServiceAvatar(service.title, service.favicon) }, chevron = false) { menu = true }
        DropdownMenu(expanded = menu, onDismissRequest = { menu = false }, shape = MaterialTheme.shapes.large, modifier = Modifier.automation()) {
            DropdownMenuItem(text = { Text(stringResource(R.string.service_reload)) }, onClick = { menu = false; onReload(service) })
            DropdownMenuItem(text = { Text(stringResource(R.string.service_refresh_auth)) }, onClick = { menu = false; onRefreshAuth(service) })
        }
    }
}

@Composable
private fun signInLabel(value: String): String? = when (value) {
    "signedIn", "authorized" -> stringResource(R.string.signed_in)
    "signedOut", "notAuthorized" -> stringResource(R.string.signed_out)
    else -> null
}

private const val SEARCH_DEBOUNCE_MS = 120L

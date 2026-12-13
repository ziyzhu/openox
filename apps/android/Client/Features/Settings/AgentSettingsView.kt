package ai.openox.ox.client.features.settings

import ai.openox.ox.R
import ai.openox.ox.client.ProvidersState
import ai.openox.ox.client.features.providers.ModelSheet
import ai.openox.ox.client.ui.ChipButton
import ai.openox.ox.client.ui.ChipStyle
import ai.openox.ox.client.ui.ConfirmDialog
import ai.openox.ox.client.ui.ErrorAlert
import ai.openox.ox.client.ui.LocalOxColors
import ai.openox.ox.client.ui.OxSheet
import ai.openox.ox.client.ui.OxSpacing
import ai.openox.ox.client.ui.RowDivider
import ai.openox.ox.client.ui.SettingsGroup
import ai.openox.ox.client.ui.SettingsRow
import ai.openox.ox.client.ui.SettingsScaffold
import ai.openox.ox.client.ui.SettingsSelectionOption
import ai.openox.ox.client.ui.SettingsSelectionPickerView
import ai.openox.ox.diagnostics.LogPrivacy
import ai.openox.ox.diagnostics.OxLog
import ai.openox.ox.platform.Device
import ai.openox.ox.runtime.LocalHost
import ai.openox.ox.runtime.agent.connection.RemoteAgent
import ai.openox.ox.runtime.agent.connection.RemoteAgentDirectory
import ai.openox.ox.runtime.agent.connection.RemoteAgentStatus
import ai.openox.ox.runtime.modelproviders.ModelProviders
import androidx.activity.compose.BackHandler
import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Check
import androidx.compose.material.icons.outlined.Add
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextField
import androidx.compose.material3.TextFieldDefaults
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.input.KeyboardCapitalization
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.launch

/** Chooses the default agent for new conversations and manages remote agents, as iOS AgentSettingsView. */
@Composable
fun AgentSettingsView(host: LocalHost, providers: ProvidersState, onLoadProviders: () -> Unit, onProvidersChanged: () -> Unit, onBack: () -> Unit) {
    val directory = host.remoteAgents
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    var revision by remember { mutableIntStateOf(0) }
    var addingAgent by remember { mutableStateOf(false) }
    var pendingRemoval by remember { mutableStateOf<RemoteAgent?>(null) }
    var errorMessage by remember { mutableStateOf<String?>(null) }
    var choosingLocalModel by remember { mutableStateOf(false) }
    var choosingRemoteModel by remember { mutableStateOf<String?>(null) }
    val configuration = remember(revision) { directory.configuration }
    val refresh = { scope.launch { directory.refreshAll(); revision++ } }
    LaunchedEffect(configuration.agents.map { it.endpoint }) { directory.refreshAll(); revision++ }
    val setDefault = { endpoint: String? ->
        if (endpoint != configuration.defaultEndpoint) {
            runCatching { directory.setDefault(endpoint) }
                .onSuccess { OxLog.info("Settings.defaultAgent", "endpoint" to (endpoint?.let(LogPrivacy::url) ?: "local")); revision++ }
                .onFailure { errorMessage = it.message }
        }
    }
    choosingRemoteModel?.let { endpoint ->
        BackHandler { choosingRemoteModel = null }
        val models = directory.models[endpoint].orEmpty()
        val agentDefault = stringResource(R.string.agent_default)
        val saved = directory.agent(endpoint)?.model
        SettingsSelectionPickerView(
            title = stringResource(R.string.default_model),
            options = listOf(SettingsSelectionOption("", "", agentDefault, "settings.defaultModel.option.agent", subtitle = directory.modelName(null, endpoint)))
                + models.map { SettingsSelectionOption(it.reference.id, "${it.reference.provider}/${it.reference.id}", it.name, "settings.defaultModel.option.${it.reference.id}", subtitle = it.reference.provider) },
            selection = saved?.let { "${it.provider}/${it.id}" } ?: "",
            onSelect = { id ->
                runCatching { directory.setDefaultModel(models.firstOrNull { "${it.reference.provider}/${it.reference.id}" == id }?.reference, endpoint) }
                    .onFailure { errorMessage = it.message }
                revision++
                choosingRemoteModel = null
            },
            onBack = { choosingRemoteModel = null },
            searchAccessibilityIdentifier = "settings.defaultModel.search",
        )
        return
    }
    SettingsScaffold(stringResource(R.string.default_agent_title), "settings.agentsPage", onBack = onBack) {
        SettingsGroup(null) {
            AgentRow(Device.localAgentName, null, configuration.defaultEndpoint == null, "settings.agents.row.local") { setDefault(null) }
            configuration.agents.forEach { agent ->
                RowDivider()
                AgentRow(
                    agent.name, subtitle(directory.statuses[agent.endpoint]), configuration.defaultEndpoint == agent.endpoint, "settings.agents.row.${agent.endpoint}",
                    onLongClick = { pendingRemoval = agent },
                ) { setDefault(agent.endpoint) }
            }
            RowDivider()
            SettingsRow(Icons.Outlined.Add, stringResource(R.string.agent_add_remote), tag = "settings.agents.add", tint = MaterialTheme.colorScheme.primary, chevron = false) { addingAgent = true }
        }
        Footer(stringResource(R.string.agent_settings_footer))
        val endpoint = configuration.defaultEndpoint
        if (endpoint == null) {
            SettingsGroup(null) {
                SettingsRow(null, stringResource(R.string.model), value = DefaultAgentValue.model(providers, stringResource(R.string.not_configured)), tag = "settings.defaultModel") {
                    choosingLocalModel = true
                }
            }
            Footer(stringResource(R.string.agent_local_model_footer))
        } else {
            val models = directory.models[endpoint].orEmpty()
            val saved = directory.agent(endpoint)?.model
            SettingsGroup(null) {
                SettingsRow(
                    null, stringResource(R.string.model), value = saved?.let { directory.modelName(it, endpoint) ?: it.id } ?: stringResource(R.string.agent_default),
                    tag = "settings.defaultModel", onClick = if (models.isEmpty()) null else ({ choosingRemoteModel = endpoint }),
                )
            }
            Footer(stringResource(R.string.agent_remote_model_footer, directory.displayName(endpoint)))
        }
        ChipButton(stringResource(R.string.agent_refresh), "settings.agents.refresh", onClick = { refresh() })
    }
    if (choosingLocalModel) {
        ModelSheet(
            providers, (providers as? ProvidersState.Loaded)?.defaultModel, onLoad = onLoadProviders,
            onChoose = { chosen ->
                OxLog.info("Settings.defaultModel", "client" to chosen.providerId, "model" to chosen.modelId)
                ModelProviders.get(context).defaultModel = chosen.providerId to chosen.modelId
                onProvidersChanged()
                choosingLocalModel = false
            },
            onDismiss = { choosingLocalModel = false },
            title = stringResource(R.string.default_model),
        )
    }
    if (addingAgent) RemoteAgentCreationSheet(directory, onAdded = { revision++ }) { addingAgent = false }
    pendingRemoval?.let { agent ->
        ConfirmDialog(
            stringResource(R.string.agent_remove_title), stringResource(R.string.agent_remove_message, agent.endpoint), stringResource(R.string.remove), "settings.agents.remove.confirm",
            onConfirm = { runCatching { directory.remove(agent.endpoint) }.onFailure { errorMessage = it.message }; revision++ },
            onDismiss = { pendingRemoval = null },
        )
    }
    ErrorAlert(stringResource(R.string.agent_change_failed), errorMessage) { errorMessage = null }
}

@Composable
private fun Footer(text: String) {
    Text(text, style = MaterialTheme.typography.bodySmall, color = LocalOxColors.current.secondary, modifier = Modifier.padding(horizontal = 20.dp))
}

@Composable
private fun subtitle(status: RemoteAgentStatus?): String = when (status) {
    is RemoteAgentStatus.Online -> stringResource(R.string.agent_reachable)
    is RemoteAgentStatus.Offline -> stringResource(R.string.unavailable)
    RemoteAgentStatus.Checking, null -> stringResource(R.string.agent_checking)
}

@OptIn(ExperimentalFoundationApi::class)
@Composable
private fun AgentRow(title: String, subtitle: String?, selected: Boolean, tag: String, onLongClick: (() -> Unit)? = null, onClick: () -> Unit) {
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .heightIn(min = OxSpacing.touch)
            .combinedClickable(role = Role.Button, onLongClick = onLongClick, onClick = onClick)
            .semantics(mergeDescendants = true) { this.selected = selected }
            .padding(horizontal = 20.dp, vertical = 14.dp)
            .testTag(tag),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(20.dp),
    ) {
        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
            Text(title, style = MaterialTheme.typography.bodyLarge)
            subtitle?.let { Text(it, style = MaterialTheme.typography.bodySmall, color = LocalOxColors.current.muted, maxLines = 1, overflow = TextOverflow.Ellipsis) }
        }
        if (selected) Icon(Icons.Filled.Check, null, tint = MaterialTheme.colorScheme.primary, modifier = Modifier.size(20.dp))
    }
}

/** Adds a remote agent by name and address, as iOS RemoteAgentCreationSheet. */
@Composable
fun RemoteAgentCreationSheet(directory: RemoteAgentDirectory, onAdded: (String) -> Unit = {}, onDismiss: () -> Unit) {
    var name by remember { mutableStateOf("") }
    var address by remember { mutableStateOf("") }
    var errorMessage by remember { mutableStateOf<String?>(null) }
    val endpoint = RemoteAgentDirectory.endpoint(address)
    val colors = TextFieldDefaults.colors(
        focusedContainerColor = Color.Transparent, unfocusedContainerColor = Color.Transparent,
        focusedIndicatorColor = Color.Transparent, unfocusedIndicatorColor = Color.Transparent,
    )
    OxSheet(onDismiss, stringResource(R.string.agent_add_remote), "settings.agents.addSheet") {
        Column(
            Modifier.fillMaxWidth().navigationBarsPadding().padding(horizontal = 20.dp).padding(bottom = OxSpacing.xl),
            verticalArrangement = Arrangement.spacedBy(OxSpacing.lg),
        ) {
            SettingsGroup(null) {
                TextField(name, { name = it }, placeholder = { Text(stringResource(R.string.name)) }, singleLine = true, colors = colors,
                    modifier = Modifier.fillMaxWidth().testTag("settings.agents.add.name"))
                RowDivider()
                TextField(address, { address = it }, placeholder = { Text("my-mac.tailnet.ts.net") }, singleLine = true, colors = colors,
                    keyboardOptions = KeyboardOptions(capitalization = KeyboardCapitalization.None, autoCorrectEnabled = false, keyboardType = KeyboardType.Uri),
                    modifier = Modifier.fillMaxWidth().testTag("settings.agents.add.endpoint"))
            }
            Footer(stringResource(R.string.agent_add_footer))
            Row(horizontalArrangement = Arrangement.spacedBy(OxSpacing.sm), modifier = Modifier.fillMaxWidth()) {
                ChipButton(stringResource(R.string.cancel), "settings.agents.add.cancel", Modifier.weight(1f), fill = true, onClick = onDismiss)
                ChipButton(stringResource(R.string.agent_add), "settings.agents.add.confirm", Modifier.weight(1f), style = ChipStyle.Primary, fill = true, enabled = endpoint != null) {
                    val target = endpoint ?: return@ChipButton
                    val trimmed = name.trim()
                    runCatching { directory.add(trimmed.ifEmpty { java.net.URI(target).host ?: target }, target) }
                        .onSuccess { onAdded(target); onDismiss() }
                        .onFailure { errorMessage = it.message }
                }
            }
        }
    }
    ErrorAlert(stringResource(R.string.agent_add_failed), errorMessage) { errorMessage = null }
}

/** The default model's display name, as iOS DefaultAgentValue. */
object DefaultAgentValue {
    fun model(providers: ProvidersState, notConfigured: String): String = (providers as? ProvidersState.Loaded)?.defaultModel?.name ?: notConfigured
}

/** The Default agent row and footer on the Profile page, as iOS DefaultAgentSettingsSection. */
@Composable
fun DefaultAgentSettingsSection(host: LocalHost, providers: ProvidersState, onOpen: () -> Unit) {
    val directory = host.remoteAgents
    val endpoint = directory.configuration.defaultEndpoint
    val value = if (endpoint == null) "${Device.localAgentName} · ${DefaultAgentValue.model(providers, stringResource(R.string.not_configured))}"
    else listOfNotNull(directory.displayName(endpoint), directory.modelName(directory.newConversationModel(endpoint), endpoint)).joinToString(" · ")
    SettingsGroup(null) { SettingsRow(null, stringResource(R.string.default_agent), value = value, tag = "settings.defaultAgent", onClick = onOpen) }
    Footer(stringResource(R.string.default_agent_footer))
}

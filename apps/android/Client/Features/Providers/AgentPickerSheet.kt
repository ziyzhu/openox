package ai.openox.ox.client.features.providers

import ai.openox.ox.R
import ai.openox.ox.client.ProvidersState
import ai.openox.ox.client.features.conversation.ChatModel
import ai.openox.ox.client.features.conversation.ChatState
import ai.openox.ox.client.features.settings.RemoteAgentCreationSheet
import ai.openox.ox.client.ui.LocalOxColors
import ai.openox.ox.client.ui.OxSheet
import ai.openox.ox.client.ui.OxSpacing
import ai.openox.ox.client.ui.RowDivider
import ai.openox.ox.client.ui.SettingsGroup
import ai.openox.ox.client.ui.SettingsRow
import ai.openox.ox.diagnostics.LogPrivacy
import ai.openox.ox.diagnostics.OxLog
import ai.openox.ox.platform.Device
import ai.openox.ox.runtime.agent.connection.RemoteAgentDirectory
import ai.openox.ox.runtime.agent.connection.RemoteAgentStatus
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Check
import androidx.compose.material.icons.outlined.Add
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp

class AgentSelection(val directory: RemoteAgentDirectory?, val select: (String?, String?) -> Unit, val selectRemoteModel: (ChatModel?) -> Unit)

@Composable
fun AgentPickerSheet(
    conversation: ChatState,
    providers: ProvidersState,
    agents: AgentSelection,
    thinking: Boolean,
    onLoadProviders: () -> Unit,
    onChoose: (ChatModel) -> Unit,
    onSetUp: (() -> Unit)?,
    onDismiss: () -> Unit,
) {
    var revision by remember { mutableIntStateOf(0) }
    LaunchedEffect(agents.directory) {
        val directory = agents.directory ?: return@LaunchedEffect
        OxLog.info("AgentPicker.refresh", "conversation" to conversation.conversationId, "reason" to "appear", "agents" to directory.agents.size)
        directory.refreshAll()
        revision++
    }
    val endpoint = conversation.agentEndpoint
    val directory = agents.directory
    if (endpoint != null && directory != null) {
        RemoteAgentModelPicker(conversation, endpoint, directory, revision, agents.selectRemoteModel, onDismiss) { AgentSelectionGroup(conversation, agents, revision) }
        return
    }
    val isChoosingInitialDefault = (providers as? ProvidersState.Loaded)?.defaultModel == null
    val scope = stringResource(
        when {
            isChoosingInitialDefault -> R.string.agent_picker_scope_default
            conversation.phase.isActive -> R.string.agent_picker_scope_busy
            else -> R.string.agent_picker_scope_immediate
        },
    )
    ModelSheet(
        providers, conversation.model, onLoadProviders,
        onChoose = { model ->
            OxLog.info("AgentPicker.select", "conversation" to conversation.conversationId, "client" to model.providerId, "model" to model.modelId)
            onChoose(model)
        },
        onDismiss = onDismiss,
        title = stringResource(if (isChoosingInitialDefault) R.string.agent_picker_choose_default else R.string.agent_picker_model_for_conversation),
        onSetUp = onSetUp,
        thinking = thinking,
        header = {
            Column(Modifier.padding(horizontal = 20.dp).padding(bottom = OxSpacing.md), verticalArrangement = Arrangement.spacedBy(OxSpacing.md)) {
                Footnote(scope)
                if (conversation.isDraft || directory?.agents?.isNotEmpty() == true || conversation.agentName != null) AgentSelectionGroup(conversation, agents, revision)
            }
        },
    )
}

@Composable
fun AgentSelectionGroup(conversation: ChatState, agents: AgentSelection, revision: Int) {
    val directory = agents.directory
    val statuses = remember(revision, directory) { directory?.statuses?.toMap().orEmpty() }
    val canChangeAgent = conversation.isDraft && conversation.conversationId == null && directory != null
    var menu by remember { mutableStateOf(false) }
    var addingAgent by remember { mutableStateOf(false) }
    val select = { endpoint: String?, name: String? ->
        menu = false
        agents.select(endpoint, name)
    }
    Column(verticalArrangement = Arrangement.spacedBy(OxSpacing.sm)) {
        SettingsGroup(null) {
            Box {
                SettingsRow(
                    null, stringResource(R.string.agent), value = conversation.agentName ?: Device.localAgentName, tag = "conversation.agentMenu",
                    chevron = canChangeAgent, onClick = if (canChangeAgent) ({ menu = true }) else null,
                )
                DropdownMenu(expanded = menu, onDismissRequest = { menu = false }, shape = MaterialTheme.shapes.large) {
                    AgentOption(Device.localAgentName, null, conversation.agentEndpoint == null, "conversation.agentOption.local") { select(null, null) }
                    directory?.agents?.forEach { agent ->
                        AgentOption(agent.name, subtitle(statuses[agent.endpoint]), conversation.agentEndpoint == agent.endpoint, "conversation.agentOption.${agent.name}") {
                            select(agent.endpoint, agent.name)
                        }
                    }
                    DropdownMenuItem(
                        text = { Text(stringResource(R.string.agent_add_remote_ellipsis)) },
                        leadingIcon = { Icon(Icons.Outlined.Add, contentDescription = null) },
                        onClick = { menu = false; addingAgent = true },
                        modifier = Modifier.testTag("conversation.agentAdd"),
                    )
                }
            }
            val endpoint = conversation.agentEndpoint
            if (endpoint != null && directory != null) {
                RowDivider()
                RemoteAgentStatusRow(statuses[endpoint] ?: RemoteAgentStatus.Checking)
            }
        }
        if (!canChangeAgent) Footnote(stringResource(R.string.agent_picker_change_requires_new))
    }
    if (addingAgent && directory != null) {
        RemoteAgentCreationSheet(directory, onAdded = { endpoint -> select(endpoint, directory.agent(endpoint)?.name) }) { addingAgent = false }
    }
}

@Composable
private fun AgentOption(title: String, subtitle: String?, selected: Boolean, tag: String, onClick: () -> Unit) {
    DropdownMenuItem(
        text = {
            Column {
                Text(title)
                subtitle?.let { Text(it, style = MaterialTheme.typography.bodySmall, color = LocalOxColors.current.muted) }
            }
        },
        leadingIcon = { if (selected) Icon(Icons.Filled.Check, contentDescription = null) else Box(Modifier.size(24.dp)) },
        onClick = onClick,
        modifier = Modifier.testTag(tag),
    )
}

@Composable
private fun subtitle(status: RemoteAgentStatus?): String = when (status) {
    is RemoteAgentStatus.Online -> status.machine
    is RemoteAgentStatus.Offline -> stringResource(R.string.agent_offline)
    RemoteAgentStatus.Checking, null -> stringResource(R.string.agent_checking)
}

@Composable
fun RemoteAgentStatusRow(status: RemoteAgentStatus) {
    Row(
        Modifier.fillMaxWidth().padding(horizontal = 20.dp, vertical = 14.dp).testTag("conversation.agentStatus"),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(OxSpacing.xs),
    ) {
        Text(stringResource(R.string.agent_status), style = MaterialTheme.typography.bodyLarge, modifier = Modifier.weight(1f))
        when (status) {
            RemoteAgentStatus.Checking -> Pill(stringResource(R.string.agent_checking), LocalOxColors.current.muted)
            is RemoteAgentStatus.Online -> {
                Pill(stringResource(R.string.agent_online), SUCCESS)
                listOf(status.implementation, status.version).filter { it.isNotEmpty() }.joinToString(" ").takeIf { it.isNotEmpty() }?.let { release ->
                    Pill(release, LocalOxColors.current.muted, Modifier.testTag("conversation.agentStatusVersion"))
                }
            }
            is RemoteAgentStatus.Offline -> Pill(stringResource(R.string.agent_offline), MaterialTheme.colorScheme.error)
        }
    }
}

@Composable
private fun Pill(text: String, tint: Color, modifier: Modifier = Modifier) {
    Text(
        text,
        style = MaterialTheme.typography.labelMedium,
        color = tint,
        maxLines = 1,
        modifier = modifier.background(tint.copy(alpha = 0.12f), RoundedCornerShape(50)).padding(horizontal = OxSpacing.sm, vertical = OxSpacing.xs),
    )
}

@Composable
private fun RemoteAgentModelPicker(
    conversation: ChatState,
    endpoint: String,
    directory: RemoteAgentDirectory,
    revision: Int,
    onSelect: (ChatModel?) -> Unit,
    onDismiss: () -> Unit,
    header: @Composable () -> Unit,
) {
    val models = remember(revision, endpoint) { directory.models[endpoint].orEmpty() }
    val folder = remember(revision, endpoint) { directory.cwd(endpoint) }
    OxSheet(onDismiss, stringResource(R.string.agent_picker_remote_title), "conversation.agentPicker.remote") {
        Column(
            Modifier.fillMaxWidth().verticalScroll(rememberScrollState()).navigationBarsPadding().padding(horizontal = 20.dp).padding(bottom = OxSpacing.xl),
            verticalArrangement = Arrangement.spacedBy(OxSpacing.lg),
        ) {
            Footnote(stringResource(R.string.agent_picker_runs_on, directory.machine(endpoint) ?: directory.displayName(endpoint)))
            header()
            SettingsGroup(null) {
                ModelOption(stringResource(R.string.agent_default), null, conversation.model == null, "conversation.modelOption.agentDefault") {
                    OxLog.info("AgentPicker.remoteModel", "agent" to LogPrivacy.url(endpoint), "model" to "default")
                    onSelect(null)
                }
                models.forEach { model ->
                    RowDivider()
                    val selected = conversation.model?.providerId == model.reference.provider && conversation.model.modelId == model.reference.id
                    ModelOption(model.name, model.reference.provider, selected, "conversation.modelOption.${model.reference.id}") {
                        OxLog.info("AgentPicker.remoteModel", "agent" to LogPrivacy.url(endpoint), "model" to model.reference.id)
                        onSelect(ChatModel(model.reference.provider, model.reference.id, model.name))
                    }
                }
            }
            folder?.let { path ->
                SettingsGroup(null) {
                    SettingsRow(null, stringResource(R.string.agent_folder), value = path.substringAfterLast('/'), tag = "conversation.agentFolder", onClick = null)
                }
            }
        }
    }
}

@Composable
private fun ModelOption(title: String, subtitle: String?, selected: Boolean, tag: String, onClick: () -> Unit) {
    SettingsRow(
        null, title, subtitle = subtitle, tag = tag, chevron = false,
        trailing = { if (selected) Icon(Icons.Filled.Check, contentDescription = null, tint = MaterialTheme.colorScheme.primary) },
        onClick = onClick,
    )
}

@Composable
private fun Footnote(text: String) {
    Text(text, style = MaterialTheme.typography.bodySmall, color = LocalOxColors.current.secondary)
}

private val SUCCESS = Color(0xFF34C759)

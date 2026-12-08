package ai.openox.ox.client.features.services

import ai.openox.ox.R
import ai.openox.ox.client.app.OxMark
import ai.openox.ox.client.ui.LocalOxColors
import ai.openox.ox.client.ui.OxSpacing
import ai.openox.ox.client.ui.RowDivider
import ai.openox.ox.client.ui.SettingsGroup
import ai.openox.ox.client.ui.SettingsRow
import ai.openox.ox.client.ui.SettingsScaffold
import ai.openox.ox.runtime.LocalHost
import ai.openox.ox.runtime.services.ActionPolicy
import ai.openox.ox.runtime.services.ActionPolicyConfiguration
import ai.openox.ox.runtime.services.ServiceDefinition
import ai.openox.ox.runtime.services.flag
import ai.openox.ox.runtime.services.string
import ai.openox.ox.runtime.vm.Actions
import androidx.activity.compose.BackHandler
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Check
import androidx.compose.material.icons.filled.UnfoldMore
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.unit.dp

val ActionPolicy.title: Int
    get() = when (this) {
        ActionPolicy.Ask -> R.string.policy_ask
        ActionPolicy.Allow -> R.string.policy_allow
        ActionPolicy.Block -> R.string.policy_block
    }

/** A policy menu showing the resolved policy, with an optional "inherit" choice, as iOS ActionPolicyPicker. */
@Composable
fun ActionPolicyPicker(
    title: String?,
    selection: ActionPolicy?,
    resolved: ActionPolicy?,
    inheritLabel: String?,
    modifier: Modifier = Modifier,
    onChange: (ActionPolicy?) -> Unit,
) {
    var expanded by remember { mutableStateOf(false) }
    val defaultLabel = stringResource(R.string.policy_default)
    Row(modifier, verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(OxSpacing.sm)) {
        title?.let { Text(it, style = MaterialTheme.typography.bodyLarge, modifier = Modifier.weight(1f)) }
        Box {
            val color = if (selection == null) LocalOxColors.current.muted else MaterialTheme.colorScheme.onSurface
            TextButton(onClick = { expanded = true }, modifier = Modifier.semantics { if (selection == null && resolved != null) stateDescription = defaultLabel }) {
                Text(resolved?.let { stringResource(it.title) } ?: defaultLabel, style = MaterialTheme.typography.bodyMedium, color = color)
                Icon(Icons.Filled.UnfoldMore, null, tint = color, modifier = Modifier.padding(start = OxSpacing.xs).size(14.dp))
            }
            DropdownMenu(expanded, { expanded = false }, shape = MaterialTheme.shapes.large) {
                if (inheritLabel != null) {
                    PolicyOption(inheritLabel, selection == null) { expanded = false; onChange(null) }
                    HorizontalDivider()
                }
                ActionPolicy.entries.forEach { policy ->
                    PolicyOption(stringResource(policy.title), selection == policy) { expanded = false; onChange(policy) }
                }
            }
        }
    }
}

@Composable
private fun PolicyOption(label: String, selected: Boolean, onClick: () -> Unit) {
    DropdownMenuItem(
        text = { Text(label) },
        trailingIcon = { if (selected) Icon(Icons.Filled.Check, null) },
        onClick = onClick,
    )
}

private sealed interface ActionPage {
    data object BuiltIn : ActionPage
    data class Group(val group: BuiltInActionGroup) : ActionPage
    data class Service(val service: ServiceDefinition) : ActionPage
}

/** Permissions for every Action: the global default, built-in Actions and each service, as iOS ActionSettingsView. */
@Composable
fun ActionSettingsView(host: LocalHost, onBack: () -> Unit) {
    var page by remember { mutableStateOf<ActionPage?>(null) }
    var revision by remember { mutableIntStateOf(0) }
    var services by remember { mutableStateOf<List<ServiceDefinition>>(emptyList()) }
    val policies = host.actionPolicies
    val configuration = remember(revision) { policies.current }
    LaunchedEffect(Unit) { services = runCatching { host.services.catalog() }.getOrDefault(emptyList()).sortedBy { it.name.lowercase() } }
    val changed = { _: Boolean -> revision++ }
    when (val current = page) {
        ActionPage.BuiltIn -> {
            BackHandler { page = null }
            BuiltInActionSettingsView(host, revision, onOpen = { page = ActionPage.Group(it) }, onChanged = { changed(true) }) { page = null }
            return
        }
        is ActionPage.Group -> {
            BackHandler { page = ActionPage.BuiltIn }
            BuiltInActionGroupSettingsView(host, current.group, revision, onChanged = { changed(true) }) { page = ActionPage.BuiltIn }
            return
        }
        is ActionPage.Service -> {
            BackHandler { page = null }
            ServiceActionSettingsView(host, current.service, revision, onChanged = { changed(true) }) { page = null }
            return
        }
        null -> Unit
    }
    val defaultLabel = stringResource(R.string.policy_default)
    SettingsScaffold(stringResource(R.string.permissions), "settings.actionsPage", onBack = onBack) {
        SettingsGroup(null) {
            ActionPolicyPicker(
                stringResource(R.string.permissions_all_actions), configuration.defaultPolicy, configuration.defaultPolicy, defaultLabel,
                Modifier.fillMaxWidth().padding(horizontal = 20.dp, vertical = OxSpacing.xs),
            ) { changed(policies.setDefaultPolicy(it)) }
        }
        Text(stringResource(R.string.permissions_footer), style = MaterialTheme.typography.bodySmall, color = LocalOxColors.current.secondary, modifier = Modifier.padding(horizontal = 20.dp))
        SettingsGroup(null) {
            SettingsRow(
                null, stringResource(R.string.permissions_built_in), value = (configuration.sources["ox"] ?: configuration.defaultPolicy)?.let { stringResource(it.title) } ?: defaultLabel,
                tag = "settings.actions.builtIn",
                leading = { OxMark(Modifier.size(32.dp), MaterialTheme.colorScheme.primary, MaterialTheme.colorScheme.primary.copy(alpha = 0.18f)) },
            ) { page = ActionPage.BuiltIn }
            services.forEach { service ->
                RowDivider()
                val source = ActionPolicyConfiguration.sourceId("web:${service.domain}:action")
                SettingsRow(
                    null, service.name, value = (configuration.sources[source] ?: configuration.defaultPolicy)?.let { stringResource(it.title) } ?: defaultLabel,
                    tag = "settings.actions.service.${service.domain}",
                    leading = { ServiceAvatar(service.name, host.icons.cached(service.manifest.string("faviconUrl")), 32.dp) },
                ) { page = ActionPage.Service(service) }
            }
        }
    }
}

private val fileSystemActions = listOf(
    Actions.fsStat, Actions.fsList, Actions.fsRead, Actions.fsAttach, Actions.visionAnalyze,
    Actions.fsWrite, Actions.fsEdit, Actions.fsRm, Actions.fsMkdir, Actions.fsMove, Actions.fsCopy, Actions.fsGlob, Actions.fsGrep,
)

private enum class BuiltInActionGroup(val title: Int) {
    conversations(R.string.actions_group_conversations),
    models(R.string.actions_group_models),
    web(R.string.actions_group_web),
    files(R.string.actions_group_files),
    memory(R.string.memory),
    skills(R.string.skills),
    services(R.string.services),
    repositories(R.string.repositories),
    settings(R.string.actions_group_settings);

    val actions: List<String> get() = Actions.builtIn.filter { it !in fileSystemActions && group(it) == this }

    companion object {
        fun group(action: String): BuiltInActionGroup = when (action) {
            Actions.appRenameConversation -> conversations
            Actions.appModel, Actions.appDefaultModel, Actions.appSetModel, Actions.appSetDefaultModel -> models
            Actions.appRepositories -> repositories
            Actions.outputRead -> files
            else -> when (action.split('.').getOrNull(1)) {
                "conversation", "user" -> conversations
                "provider", "secret" -> models
                "web" -> web
                "artifact", "vision", "widget" -> files
                "memory" -> memory
                "skill" -> skills
                "service" -> services
                "repository" -> repositories
                else -> settings
            }
        }
    }
}

@Composable
private fun BuiltInActionSettingsView(host: LocalHost, revision: Int, onOpen: (BuiltInActionGroup) -> Unit, onChanged: () -> Unit, onBack: () -> Unit) {
    val policies = host.actionPolicies
    val configuration = remember(revision) { policies.current }
    SettingsScaffold(stringResource(R.string.permissions_built_in), "settings.actions.builtInPage", onBack = onBack) {
        SettingsGroup(null) {
            ActionPolicyPicker(
                stringResource(R.string.permissions_all_built_in), configuration.sources["ox"], (configuration.sources["ox"] ?: configuration.defaultPolicy), stringResource(R.string.policy_default),
                Modifier.fillMaxWidth().padding(horizontal = 20.dp, vertical = OxSpacing.xs),
            ) { if (policies.setSourcePolicy(it, "ox")) onChanged() }
        }
        SettingsGroup(null) {
            BuiltInActionGroup.entries.forEachIndexed { index, group ->
                if (index > 0) RowDivider()
                SettingsRow(null, stringResource(group.title), tag = "settings.actions.group.${group.name}") { onOpen(group) }
            }
        }
    }
}

@Composable
private fun BuiltInActionGroupSettingsView(host: LocalHost, group: BuiltInActionGroup, revision: Int, onChanged: () -> Unit, onBack: () -> Unit) {
    val policies = host.actionPolicies
    val configuration = remember(revision) { policies.current }
    val actions = if (group == BuiltInActionGroup.web) group.actions + configuration.actions.keys.filter { Actions.browserSiteOf(it) != null }.sorted() else group.actions
    SettingsScaffold(stringResource(group.title), "settings.actions.groupPage", onBack = onBack) {
        SettingsGroup(null) {
            actions.forEachIndexed { index, action ->
                if (index > 0) RowDivider()
                Row(Modifier.fillMaxWidth().padding(horizontal = 20.dp, vertical = OxSpacing.xs).testTag("settings.actions.action.$action"), verticalAlignment = Alignment.CenterVertically) {
                    Text(Actions.label(action) ?: action, style = MaterialTheme.typography.bodyLarge, modifier = Modifier.weight(1f))
                    ActionPolicyPicker(null, configuration.actions[action], host.approvals.policy(action), stringResource(R.string.policy_default)) {
                        if (policies.setPolicy(it, action)) onChanged()
                    }
                }
            }
        }
    }
}

@Composable
private fun ServiceActionSettingsView(host: LocalHost, service: ServiceDefinition, revision: Int, onChanged: () -> Unit, onBack: () -> Unit) {
    val policies = host.actionPolicies
    val configuration = remember(revision) { policies.current }
    val source = ActionPolicyConfiguration.sourceId("web:${service.domain}:action")
    SettingsScaffold(service.name, "settings.actions.servicePage", onBack = onBack) {
        SettingsGroup(null) {
            ActionPolicyPicker(
                stringResource(R.string.permissions_all_service), configuration.sources[source], (configuration.sources[source] ?: configuration.defaultPolicy), stringResource(R.string.policy_default),
                Modifier.fillMaxWidth().padding(horizontal = 20.dp, vertical = OxSpacing.xs),
            ) { if (policies.setSourcePolicy(it, source)) onChanged() }
        }
        SettingsGroup(null) {
            service.actions.forEachIndexed { index, action ->
                if (index > 0) RowDivider()
                val id = action.string("id") ?: return@forEachIndexed
                val qualified = service.qualified(id)
                val defaultPolicy = if (action.flag("requireApproval")) ActionPolicy.Ask else ActionPolicy.Allow
                Row(Modifier.fillMaxWidth().padding(horizontal = 20.dp, vertical = OxSpacing.xs), verticalAlignment = Alignment.CenterVertically) {
                    Text(action.string("label") ?: id, style = MaterialTheme.typography.bodyLarge, modifier = Modifier.weight(1f))
                    ActionPolicyPicker(null, configuration.actions[qualified], host.approvals.policy(qualified, defaultPolicy), stringResource(R.string.policy_default)) {
                        if (policies.setPolicy(it, qualified)) onChanged()
                    }
                }
            }
        }
    }
}

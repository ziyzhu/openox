package ai.openox.ox.client.features.profile

import ai.openox.ox.R
import ai.openox.ox.client.features.settings.Loadable
import ai.openox.ox.client.features.settings.SettingsPage
import ai.openox.ox.client.features.settings.SettingsViewModel
import ai.openox.ox.client.features.settings.locationLabel
import ai.openox.ox.client.ui.ErrorAlert
import ai.openox.ox.client.ui.LoadingRow
import ai.openox.ox.client.ui.LocalOxColors
import ai.openox.ox.client.ui.OxSpacing
import ai.openox.ox.diagnostics.OxLog
import ai.openox.ox.platform.Device
import ai.openox.ox.runtime.LocalHost
import ai.openox.ox.runtime.agent.connection.RemoteAgentDirectory
import ai.openox.ox.runtime.profile.Profile
import ai.openox.ox.runtime.profile.ProfilePackage
import ai.openox.ox.runtime.profile.ProfileStore
import ai.openox.ox.runtime.profile.exportCopy
import ai.openox.ox.runtime.profile.exportProfile
import ai.openox.ox.runtime.storage.AppStoragePaths
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import ai.openox.ox.client.ui.Outlined
import ai.openox.ox.client.ui.SettingsGroup
import ai.openox.ox.client.ui.SettingsRow
import ai.openox.ox.client.ui.SettingsScaffold
import ai.openox.ox.client.ui.TextDialog
import ai.openox.ox.runtime.services.string
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.CheckCircle
import androidx.compose.material.icons.outlined.DriveFileRenameOutline
import androidx.compose.material.icons.outlined.Folder
import androidx.compose.material.icons.outlined.Key
import androidx.compose.material.icons.outlined.Shield
import androidx.compose.material.icons.outlined.FolderOpen
import androidx.compose.material.icons.outlined.Lightbulb
import androidx.compose.material.icons.outlined.Psychology
import androidx.compose.material3.MaterialTheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.res.stringResource
import androidx.lifecycle.compose.collectAsStateWithLifecycle

/** Selecting and exporting a local Profile from its detail page, as iOS ProfileSettingsView's toolbar and export section. */
class LocalProfileActions(val profileID: String, val isSelected: Boolean, val switchProfile: suspend (String) -> Unit)

@Composable
fun ProfilePage(model: SettingsViewModel, local: LocalProfileActions?, onOpen: (SettingsPage) -> Unit, onBack: () -> Unit) {
    val state by model.profile.collectAsStateWithLifecycle()
    val active = (state as? Loadable.Loaded)?.value
    var renaming by remember { mutableStateOf(false) }
    LaunchedEffect(model) { model.loadProfile() }
    if (local != null && !local.isSelected) {
        InactiveProfilePage(local, onBack)
        return
    }
    val profile = active
    SettingsScaffold(profile?.name ?: stringResource(R.string.profile), "settings.profileDetail", onBack = onBack, action = local?.let { { ProfileSelectionButton(it) } }) {
        if (profile == null) {
            LoadingRow()
            return@SettingsScaffold
        }
        SettingsGroup(null) {
            SettingsRow(Icons.Outlined.DriveFileRenameOutline, stringResource(R.string.name), value = profile.name, tag = "settings.profileRename",
                onClick = if (model.supports("profile.update")) ({ renaming = true }) else null)
            SettingsRow(Icons.Outlined.Folder, stringResource(R.string.location), value = locationLabel(profile), tag = "settings.profileLocation", chevron = false, onClick = null)
        }
        SettingsGroup(null) {
            SettingsRow(Icons.Outlined.FolderOpen, stringResource(R.string.files), tag = "settings.files") { onOpen(SettingsPage.Files) }
            if (model.supports("skills.list")) SettingsRow(Icons.Outlined.Lightbulb, stringResource(R.string.skills), tag = "settings.skills") { onOpen(SettingsPage.Skills) }
            SettingsRow(Icons.Outlined.Psychology, stringResource(R.string.memory), tag = "settings.memory") { onOpen(SettingsPage.Memory) }
        }
        if (local != null) SettingsGroup(null) {
            SettingsRow(Icons.Outlined.Shield, stringResource(R.string.permissions), tag = "settings.actions") { onOpen(SettingsPage.Permissions) }
            SettingsRow(Icons.Outlined.Key, stringResource(R.string.secrets), tag = "settings.secrets") { onOpen(SettingsPage.Secrets) }
        }
        if (local != null) ProfileExportSection(local.profileID)
    }
    if (renaming && profile != null) {
        TextDialog(stringResource(R.string.rename), profile.name, stringResource(R.string.save), "settings.profileRename", { model.renameProfile(it) }) { renaming = false }
    }
}

@Composable
private fun InactiveProfilePage(local: LocalProfileActions, onBack: () -> Unit) {
    val context = LocalContext.current
    var profile by remember { mutableStateOf<Profile?>(null) }
    var agentName by remember { mutableStateOf<String?>(null) }
    LaunchedEffect(local.profileID) {
        withContext(Dispatchers.IO) {
            profile = ProfileStore.profiles(AppStoragePaths(context)).firstOrNull { it.id == local.profileID }
            agentName = profile?.let { RemoteAgentDirectory.defaultAgentName(it.stateRoot) }
        }
    }
    SettingsScaffold(profile?.name ?: stringResource(R.string.profile), "settings.profileDetail", onBack = onBack, action = { ProfileSelectionButton(local) }) {
        val current = profile ?: return@SettingsScaffold LoadingRow()
        Column(verticalArrangement = Arrangement.spacedBy(OxSpacing.sm)) {
            SettingsGroup(null) { SettingsRow(null, stringResource(R.string.default_agent), value = agentName ?: Device.localAgentName, tag = "settings.defaultAgent", chevron = false, onClick = null) }
            ProfileFooter(stringResource(R.string.profile_inactive_footer))
        }
        SettingsGroup(null) {
            SettingsRow(Icons.Outlined.DriveFileRenameOutline, stringResource(R.string.name), value = current.name, tag = "settings.profileRename", chevron = false, onClick = null)
            SettingsRow(Icons.Outlined.Folder, stringResource(R.string.location), value = stringResource(if (current.location == Profile.Location.Local) R.string.location_local else R.string.location_external),
                tag = "settings.profileDetail.location", chevron = false, onClick = null)
        }
        ProfileExportSection(current.id)
    }
}

@Composable
private fun ProfileSelectionButton(local: LocalProfileActions) {
    val scope = rememberCoroutineScope()
    var busy by remember { mutableStateOf(false) }
    var errorMessage by remember { mutableStateOf<String?>(null) }
    val label = stringResource(if (local.isSelected) R.string.profile_current else R.string.profile_use_this)
    TextButton(
        onClick = {
            busy = true
            OxLog.info("ProfileSettings.select", "id" to local.profileID)
            scope.launch {
                try { local.switchProfile(local.profileID) }
                catch (error: CancellationException) { throw error }
                catch (error: Exception) {
                    errorMessage = error.message
                    OxLog.error("ProfileSettings.select", error, "id" to local.profileID)
                } finally { busy = false }
            }
        },
        enabled = !busy && !local.isSelected,
        modifier = Modifier.testTag("settings.profileSelection").semantics { contentDescription = label },
    ) { Text(stringResource(if (local.isSelected) R.string.profile_in_use else R.string.profile_use)) }
    ErrorAlert(stringResource(R.string.profile), errorMessage) { errorMessage = null }
}

@Composable
private fun ProfileExportSection(profileID: String) {
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    var progress by remember { mutableStateOf<Double?>(null) }
    var errorMessage by remember { mutableStateOf<String?>(null) }
    val export = rememberLauncherForActivityResult(ActivityResultContracts.OpenDocumentTree()) { parent ->
        if (parent == null) return@rememberLauncherForActivityResult
        progress = 0.02
        scope.launch {
            try {
                val profile = withContext(Dispatchers.IO) { ProfileStore.profiles(AppStoragePaths(context)).firstOrNull { it.id == profileID } } ?: return@launch
                val host = LocalHost.get(context)
                if (host.profileId == profileID) host.exportProfile(parent) { progress = it }
                else ProfilePackage.exportCopy(context, profile, parent) { progress = it }
            } catch (error: CancellationException) { throw error }
            catch (error: Exception) {
                errorMessage = error.message
                OxLog.error("ProfileSettings.export", error, "id" to profileID)
            } finally { progress = null }
        }
    }
    Column(verticalArrangement = Arrangement.spacedBy(OxSpacing.sm)) {
        SettingsGroup(null) {
            SettingsRow(null, stringResource(R.string.profile_export_copy), value = progress?.let { "${(it * 100).toInt()}%" }, tag = "settings.profileExport.$profileID", chevron = false) {
                if (progress == null) export.launch(null)
            }
        }
        ProfileFooter(stringResource(R.string.profile_export_footer))
    }
    ErrorAlert(stringResource(R.string.profile), errorMessage) { errorMessage = null }
}

@Composable
private fun ProfileFooter(text: String) {
    Text(text, style = MaterialTheme.typography.bodySmall, color = LocalOxColors.current.secondary, modifier = Modifier.padding(horizontal = 20.dp))
}

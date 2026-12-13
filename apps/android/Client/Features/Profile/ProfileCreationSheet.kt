package ai.openox.ox.client.features.profile

import ai.openox.ox.R
import ai.openox.ox.client.features.conversation.ImportReviewSheet
import ai.openox.ox.client.HostViewModel
import ai.openox.ox.diagnostics.OxLog
import ai.openox.ox.runtime.LocalHost
import ai.openox.ox.runtime.profile.ProfileStore
import ai.openox.ox.runtime.profile.exportProfile
import ai.openox.ox.runtime.storage.AppStoragePaths
import android.net.Uri
import android.provider.DocumentsContract
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.foundation.layout.fillMaxWidth
import java.io.File
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

@Composable
internal fun ProfileCreationSheet(hostModel: HostViewModel, dismiss: () -> Unit) {
    val context = LocalContext.current
    val unavailableFolder = stringResource(R.string.profile_folder_unavailable)
    val scope = rememberCoroutineScope()
    var name by remember { mutableStateOf("") }
    var parent by remember { mutableStateOf<File?>(null) }
    var busy by remember { mutableStateOf(false) }
    var errorMessage by remember { mutableStateOf<String?>(null) }
    val picker = rememberLauncherForActivityResult(ActivityResultContracts.OpenDocumentTree()) { uri ->
        if (uri != null) {
            val directory = profileDirectory(uri)
            if (directory?.canWrite() == true) parent = directory else errorMessage = unavailableFolder
        }
    }
    ImportReviewSheet(stringResource(R.string.profile_create_title), "settings.profileCreate", busy, dismiss) {
        OutlinedTextField(name, { name = it }, label = { Text(stringResource(R.string.profile_create_name)) }, modifier = Modifier.fillMaxWidth().testTag("settings.profileCreate.name"), enabled = !busy, singleLine = true)
        TextButton({ picker.launch(null) }, Modifier.testTag("settings.profileCreate.location"), enabled = !busy) { Text(stringResource(R.string.profile_save_in) + ": " + (parent?.name ?: stringResource(R.string.profile_on_device))) }
        if (parent != null) TextButton({ parent = null }, Modifier.testTag("settings.profileCreate.local"), enabled = !busy) { Text(stringResource(R.string.profile_use_device)) }
        Button({
            busy = true
            scope.launch {
                try {
                    val profile = withContext(Dispatchers.IO) { ProfileStore.createProfile(AppStoragePaths(context), name, parent) }
                    hostModel.switchProfile(profile.id)
                    dismiss()
                } catch (error: CancellationException) { throw error }
                catch (error: Exception) { errorMessage = error.message; OxLog.error("StorageRoot.createProfile", error) }
                finally { busy = false }
            }
        }, Modifier.fillMaxWidth().testTag("settings.profileCreate.confirm"), enabled = name.isNotBlank() && !busy) { Text(stringResource(R.string.profile_create_confirm)) }
    }
    errorMessage?.let { message -> AlertDialog(onDismissRequest = { errorMessage = null }, title = { Text(stringResource(R.string.profile_create_failed)) }, text = { Text(message) }, confirmButton = { TextButton({ errorMessage = null }) { Text(stringResource(R.string.ok)) } }) }
}

private fun profileDirectory(uri: Uri): File? {
    if (uri.authority != "com.android.externalstorage.documents") return null
    val id = DocumentsContract.getTreeDocumentId(uri)
    val volume = id.substringBefore(':')
    val relative = id.substringAfter(':', "")
    if (relative.split('/').any { it == ".." || it == "." }) return null
    val root = if (volume == "primary") android.os.Environment.getExternalStorageDirectory() else File("/storage", volume)
    return File(root, relative)
}

@Composable
internal fun ProfilePackageActions(host: LocalHost, hostModel: HostViewModel, onSwitched: () -> Unit) {
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    var creating by remember { mutableStateOf(false) }
    var busy by remember { mutableStateOf(false) }
    var errorMessage by remember { mutableStateOf<String?>(null) }
    var profiles by remember(host) { mutableStateOf(ProfileStore.profiles(AppStoragePaths(context))) }
    val export = rememberLauncherForActivityResult(ActivityResultContracts.OpenDocumentTree()) { parent ->
        if (parent != null) {
            busy = true
            scope.launch {
                try { host.exportProfile(parent) }
                catch (error: CancellationException) { throw error }
                catch (error: Exception) { errorMessage = error.message; OxLog.error("ProfilePackage.export", error) }
                finally { busy = false }
            }
        }
    }
    ai.openox.ox.client.ui.SettingsGroup(null) {
        TextButton({ creating = true }, Modifier.fillMaxWidth().testTag("settings.profileCreate"), enabled = !busy) { Text(stringResource(R.string.profile_create_title)) }
        TextButton({ export.launch(null) }, Modifier.fillMaxWidth().testTag("settings.profileExport.${host.profileId}"), enabled = !busy) { Text(stringResource(R.string.profile_export_copy)) }
        profiles.filter { it.id != host.profileId }.forEach { profile ->
            TextButton({
                busy = true
                scope.launch {
                    try { hostModel.switchProfile(profile.id); onSwitched() }
                    catch (error: CancellationException) { throw error }
                    catch (error: Exception) { errorMessage = error.message; OxLog.error("StorageRoot.switchProfile", error) }
                    finally { busy = false }
                }
            }, Modifier.fillMaxWidth().testTag("settings.profileUse.${profile.id}"), enabled = !busy) { Text(profile.name) }
        }
        if (busy) ai.openox.ox.client.ui.LoadingRow()
    }
    if (creating) ProfileCreationSheet(hostModel) { creating = false; profiles = ProfileStore.profiles(AppStoragePaths(context)); onSwitched() }
    errorMessage?.let { message -> AlertDialog(onDismissRequest = { errorMessage = null }, title = { Text(stringResource(R.string.profile_export_failed)) }, text = { Text(message) }, confirmButton = { TextButton({ errorMessage = null }) { Text(stringResource(R.string.ok)) } }) }
}

package ai.openox.ox.client.features.profile

import ai.openox.ox.R
import ai.openox.ox.client.ui.ErrorAlert
import ai.openox.ox.client.ui.OxSpacing
import ai.openox.ox.client.ui.RowDivider
import ai.openox.ox.client.ui.SettingsGroup
import ai.openox.ox.client.ui.SettingsRow
import ai.openox.ox.diagnostics.OxLog
import ai.openox.ox.runtime.profile.ProfileStore
import ai.openox.ox.runtime.storage.AppStoragePaths
import android.net.Uri
import android.provider.DocumentsContract
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import java.io.File
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

@Composable
internal fun ProfileCreationSheet(switchProfile: suspend (String) -> Unit, dismiss: () -> Unit) {
    val context = LocalContext.current
    val deniedFolder = stringResource(R.string.profile_folder_denied)
    val scope = rememberCoroutineScope()
    var name by remember { mutableStateOf("") }
    var parent by remember { mutableStateOf<File?>(null) }
    var busy by remember { mutableStateOf(false) }
    var errorMessage by remember { mutableStateOf<String?>(null) }
    val picker = rememberLauncherForActivityResult(ActivityResultContracts.OpenDocumentTree()) { uri ->
        if (uri != null) {
            val directory = profileDirectory(uri)
            if (directory?.canWrite() == true) parent = directory else errorMessage = deniedFolder.format(uri.lastPathSegment?.substringAfterLast(':').orEmpty())
        }
    }
    val create = {
        busy = true
        scope.launch {
            try {
                val profile = withContext(Dispatchers.IO) { ProfileStore.createProfile(AppStoragePaths(context), name, parent) }
                switchProfile(profile.id)
                dismiss()
            } catch (error: CancellationException) { throw error }
            catch (error: Exception) {
                errorMessage = error.message
                OxLog.error("StorageRoot.create", error)
            } finally { busy = false }
        }
        Unit
    }
    Dialog(onDismissRequest = { if (!busy) dismiss() }, properties = DialogProperties(usePlatformDefaultWidth = false, dismissOnBackPress = !busy, dismissOnClickOutside = !busy)) {
        Surface(Modifier.fillMaxSize(), color = MaterialTheme.colorScheme.background) {
            Column(Modifier.fillMaxSize().systemBarsPadding()) {
                Box(Modifier.fillMaxWidth().padding(horizontal = OxSpacing.lg, vertical = OxSpacing.sm)) {
                    TextButton(dismiss, Modifier.align(Alignment.CenterStart).testTag("settings.profileCreate.cancel"), enabled = !busy) { Text(stringResource(R.string.cancel)) }
                    Text(stringResource(R.string.profile_create_title), style = MaterialTheme.typography.titleMedium, modifier = Modifier.align(Alignment.Center))
                    TextButton(create, Modifier.align(Alignment.CenterEnd).testTag("settings.profileCreate.confirm"), enabled = name.isNotBlank() && !busy) { Text(stringResource(R.string.profile_create_confirm)) }
                }
                Column(Modifier.weight(1f).verticalScroll(rememberScrollState()).padding(horizontal = 20.dp, vertical = OxSpacing.lg)) {
                    SettingsGroup(null) {
                        TextField(name, { name = it }, placeholder = { Text(stringResource(R.string.profile_create_name)) }, singleLine = true, enabled = !busy,
                            colors = TextFieldDefaults.colors(focusedContainerColor = MaterialTheme.colorScheme.surface, unfocusedContainerColor = MaterialTheme.colorScheme.surface, disabledContainerColor = MaterialTheme.colorScheme.surface),
                            modifier = Modifier.fillMaxWidth().testTag("settings.profileCreate.name"))
                        RowDivider()
                        SettingsRow(null, stringResource(R.string.profile_save_in), value = parent?.name ?: stringResource(R.string.location_local), tag = "settings.profileCreate.location") { if (!busy) picker.launch(null) }
                        if (parent != null) {
                            RowDivider()
                            SettingsRow(null, stringResource(R.string.profile_use_device), tag = "settings.profileCreate.local", tint = MaterialTheme.colorScheme.primary, chevron = false) { parent = null }
                        }
                    }
                }
            }
        }
    }
    ErrorAlert(stringResource(R.string.profile_create_failed), errorMessage) { errorMessage = null }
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

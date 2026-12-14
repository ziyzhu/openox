package ai.openox.ox.client.features.conversation

import ai.openox.ox.R
import ai.openox.ox.client.ui.CellularAutomatonLoader
import ai.openox.ox.runtime.profile.ConversationImportCoordinator
import ai.openox.ox.runtime.profile.ConversationImportProposal
import android.text.format.Formatter
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties

@Composable
internal fun ConversationImportView(proposal: ConversationImportProposal, coordinator: ConversationImportCoordinator) {
    val isSaving = coordinator.isSaving
    val header = proposal.header
    val bytes = header.files.filter { it.path.startsWith("artifacts/") }.sumOf { it.bytes }
    ImportReviewSheet(stringResource(R.string.package_add_conversation), "conversationImport", isSaving, coordinator::dismissProposal, actions = {
        Button(coordinator::install, Modifier.fillMaxWidth().testTag("conversationImport.add"), enabled = !isSaving) { Text(stringResource(R.string.package_add_conversation)) }
    }) {
        Column(Modifier.testTag("conversationImport.preview"), verticalArrangement = Arrangement.spacedBy(4.dp)) {
            Text(header.title, style = MaterialTheme.typography.headlineSmall)
            Text(stringResource(R.string.package_message_count, header.turnCount))
        }
        Text(stringResource(R.string.package_file_count, header.artifactCount, Formatter.formatFileSize(LocalContext.current, bytes)))
        if (header.hasCompactedContext) {
            Text(stringResource(R.string.package_compacted_context), style = MaterialTheme.typography.titleSmall)
            Text(stringResource(R.string.package_compacted_warning))
        }
        if (header.serviceDomains.isNotEmpty()) {
            Text(stringResource(R.string.package_referenced_services), style = MaterialTheme.typography.titleSmall)
            Text(header.serviceDomains.joinToString(", "))
            Text(stringResource(R.string.package_services_not_attached))
        }
    }
}

@Composable
internal fun ImportReviewSheet(title: String, tag: String, isSaving: Boolean, onDismiss: () -> Unit, actions: @Composable ColumnScope.() -> Unit = {}, content: @Composable ColumnScope.() -> Unit) {
    Dialog(onDismissRequest = { if (!isSaving) onDismiss() }, properties = DialogProperties(usePlatformDefaultWidth = false, dismissOnBackPress = !isSaving, dismissOnClickOutside = !isSaving)) {
        Surface(Modifier.fillMaxSize(), color = MaterialTheme.colorScheme.background) {
            Column(Modifier.fillMaxSize().systemBarsPadding().padding(20.dp), verticalArrangement = Arrangement.spacedBy(20.dp)) {
                Box(Modifier.fillMaxWidth()) {
                    TextButton(onDismiss, Modifier.testTag("$tag.cancel").align(androidx.compose.ui.Alignment.CenterStart), enabled = !isSaving) { Text(stringResource(R.string.cancel)) }
                    Text(title, style = MaterialTheme.typography.titleMedium, modifier = Modifier.align(androidx.compose.ui.Alignment.Center).widthIn(max = 220.dp))
                }
                Column(Modifier.weight(1f).verticalScroll(rememberScrollState()), verticalArrangement = Arrangement.spacedBy(20.dp), content = content)
                Column(Modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(8.dp), content = actions)
                if (isSaving) CellularAutomatonLoader()
            }
        }
    }
}

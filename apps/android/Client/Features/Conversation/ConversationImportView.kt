package ai.openox.ox.client.features.conversation

import ai.openox.ox.R
import ai.openox.ox.client.features.services.ServiceImportView
import ai.openox.ox.client.features.skills.SkillImportView
import ai.openox.ox.client.ui.CellularAutomatonLoader
import ai.openox.ox.runtime.files.readLimitedBytes
import ai.openox.ox.runtime.LocalHost
import ai.openox.ox.runtime.profile.ConversationImportCoordinator
import ai.openox.ox.runtime.services.repository.ServiceImportCoordinator
import ai.openox.ox.runtime.services.repository.ServiceImportProposal
import ai.openox.ox.runtime.skills.SkillImportCoordinator
import ai.openox.ox.runtime.profile.ConversationImportProposal
import ai.openox.ox.runtime.profile.ConversationPackageCodec
import ai.openox.ox.runtime.services.repository.ServicePackageCodec
import ai.openox.ox.runtime.skills.SkillImportProposal
import ai.openox.ox.runtime.skills.SkillPackageCodec
import ai.openox.ox.diagnostics.OxLog
import android.net.Uri
import android.provider.OpenableColumns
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
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

@Composable
fun ConversationImportView(proposal: ConversationImportProposal, isSaving: Boolean, install: () -> Unit, dismissProposal: () -> Unit) {
    val header = proposal.header
    val bytes = header.files.filter { it.path.startsWith("artifacts/") }.sumOf { it.bytes }
    ImportReviewSheet(stringResource(R.string.package_add_conversation), "conversationImport", isSaving, dismissProposal, actions = {
        Button(install, Modifier.fillMaxWidth().testTag("conversationImport.add"), enabled = !isSaving) { Text(stringResource(R.string.package_add_conversation)) }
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

private sealed interface ImportState {
    data object Idle : ImportState
    data object Loading : ImportState
    data class Conversation(val proposal: ConversationImportProposal) : ImportState
    data class Service(val proposal: ServiceImportProposal) : ImportState
    data class Skill(val proposal: SkillImportProposal) : ImportState
    data class Saving(val proposal: ImportState) : ImportState
}

@Composable
internal fun PackageImports(uri: Uri?, host: LocalHost, onConsumed: (Uri) -> Unit, onImported: (String?) -> Unit) {
    val context = LocalContext.current
    val waitMessage = stringResource(R.string.package_wait_for_import)
    val tooLarge = stringResource(R.string.package_too_large)
    val openFailed = stringResource(R.string.package_open_failed)
    val scope = rememberCoroutineScope()
    val conversations = remember(host) { ConversationImportCoordinator(host) }
    val services = remember(host) { ServiceImportCoordinator(host) }
    val skills = remember(host) { SkillImportCoordinator(host) }
    var state by remember { mutableStateOf<ImportState>(ImportState.Idle) }
    var errorMessage by remember { mutableStateOf<String?>(null) }
    DisposableEffect(host) {
        onDispose {
            (state as? ImportState.Conversation)?.proposal?.payload?.scratch?.close()
        }
    }
    val dismiss = {
        val proposal = (state as? ImportState.Conversation)?.proposal
        proposal?.payload?.scratch?.close()
        state = ImportState.Idle
    }
    LaunchedEffect(uri) {
        if (uri == null) return@LaunchedEffect
        if (state is ImportState.Saving) {
            errorMessage = waitMessage
            OxLog.info("ConversationImport.rejected", "reason" to "saving")
            onConsumed(uri)
            return@LaunchedEffect
        }
        dismiss()
        state = ImportState.Loading
        try {
            state = withContext(Dispatchers.IO) {
                val name = context.contentResolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME), null, null, null)?.use { cursor -> if (cursor.moveToFirst()) cursor.getString(0) else null } ?: uri.lastPathSegment.orEmpty()
                val extension = name.substringAfterLast('.').lowercase()
                if (extension == "conversation" || extension == "chat") {
                    val file = java.io.File.createTempFile("conversation-import-", ".zip", context.cacheDir)
                    try {
                        context.contentResolver.openInputStream(uri)?.use { input -> file.outputStream().use { output ->
                            val buffer = ByteArray(128 * 1024)
                            var total = 0L
                            while (true) {
                                val count = input.read(buffer)
                                if (count < 0) break
                                total += count
                                check(total <= ConversationPackageCodec.maximumPackageBytes) { tooLarge }
                                output.write(buffer, 0, count)
                            }
                        } } ?: error(openFailed)
                        return@withContext ImportState.Conversation(conversations.receive(file, name))
                    } finally { file.delete() }
                }
                val limit = when (extension) { "skill" -> SkillPackageCodec.MAXIMUM_PACKAGE_BYTES; "service" -> ServicePackageCodec.MAXIMUM_PACKAGE_BYTES; else -> error(openFailed) }
                val bytes = context.contentResolver.openInputStream(uri)?.use { it.readLimitedBytes(limit) } ?: error(openFailed)
                check(bytes.size <= limit) { tooLarge }
                when (extension) {
                    "service" -> ImportState.Service(services.receive(bytes, name))
                    "skill" -> ImportState.Skill(skills.receive(bytes, name))
                    else -> error(openFailed)
                }.also { OxLog.info("PackageImport.ready", "source" to name) }
            }
        } catch (error: CancellationException) { throw error }
        catch (error: Exception) {
            state = ImportState.Idle
            errorMessage = error.message
            OxLog.error("PackageImport.open", error)
        } finally { onConsumed(uri) }
    }
    fun install(operation: suspend () -> String?) {
        val proposal = state
        if (proposal is ImportState.Saving) return
        state = ImportState.Saving(proposal)
        scope.launch {
            try {
                val id = withContext(Dispatchers.IO) { operation() }
                (proposal as? ImportState.Conversation)?.proposal?.payload?.scratch?.close()
                state = ImportState.Idle
                onImported(id)
            } catch (error: CancellationException) {
                (proposal as? ImportState.Conversation)?.proposal?.payload?.scratch?.close()
                throw error
            }
            catch (error: Exception) {
                state = proposal
                errorMessage = error.message
                OxLog.error("PackageImport.save", error)
            }
        }
    }
    val saving = state is ImportState.Saving
    when (val review = (state as? ImportState.Saving)?.proposal ?: state) {
        is ImportState.Conversation -> ConversationImportView(review.proposal, saving, { install { conversations.install(review.proposal) } }, dismiss)
        is ImportState.Service -> ServiceImportView(review.proposal.payload, host, saving, { replacing -> install { services.install(review.proposal, replacing); null } }, dismiss)
        is ImportState.Skill -> SkillImportView(review.proposal, host, saving, { choice -> install { skills.install(review.proposal, choice); null } }, dismiss)
        ImportState.Loading -> Dialog(onDismissRequest = {}) { CellularAutomatonLoader() }
        else -> Unit
    }
    errorMessage?.let { message -> AlertDialog(onDismissRequest = { errorMessage = null }, title = { Text(stringResource(R.string.package_import_failed)) }, text = { Text(message) }, confirmButton = { TextButton({ errorMessage = null }) { Text(stringResource(R.string.ok)) } }) }
}

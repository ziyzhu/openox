package ai.openox.ox.client.features.conversation

import ai.openox.ox.client.features.files.FileLibraryRow
import ai.openox.ox.R
import ai.openox.ox.client.ui.OxSheet
import ai.openox.ox.client.ui.OxSpacing
import ai.openox.ox.client.ui.pressable
import ai.openox.ox.diagnostics.OxLog
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp

/** Every file attached to or produced in the conversation, newest first, as iOS ConversationFilesSheet. */
@Composable
fun ConversationFilesSheet(files: List<FileRef>, onOpenFile: (FileRef) -> Unit, onDismiss: () -> Unit) {
    OxSheet(onDismiss, stringResource(R.string.files), "conversation.file.list") {
        LazyColumn(
            modifier = Modifier.fillMaxWidth().navigationBarsPadding(),
            contentPadding = PaddingValues(start = OxSpacing.lg, end = OxSpacing.lg, bottom = OxSpacing.lg),
            verticalArrangement = Arrangement.spacedBy(OxSpacing.sm),
        ) {
            items(files, key = { it.attachmentId ?: it.path ?: it.name }) { file ->
                FileLibraryRow(
                    file,
                    modifier = Modifier
                        .clip(RoundedCornerShape(24.dp))
                        .pressable({
                            OxLog.info("ConversationFilesSheet.navigation", "action" to "select", "filename" to file.name)
                            onOpenFile(file)
                        }, enabled = true)
                        .testTag("conversation.file.item.${file.name}"),
                )
            }
        }
    }
}

/** Files in a transcript, newest first and unique by name, as iOS ConversationDocument.referencedFiles. */
internal fun conversationFiles(items: List<TranscriptItem>): List<FileRef> {
    val seen = mutableSetOf<String>()
    return items.asReversed().flatMap { item ->
        when (item) {
            is TranscriptItem.UserText -> item.attachments
            is TranscriptItem.AgentContent -> item.parts.filterIsInstance<AgentPart.File>().map { it.file }
            else -> emptyList()
        }
    }.filter { seen.add(it.name.lowercase()) }
}

package ai.openox.ox.client.features.files

import ai.openox.ox.client.features.conversation.OxMarkdown
import ai.openox.ox.client.ui.CellularAutomatonLoader
import ai.openox.ox.client.ui.OxSpacing
import ai.openox.ox.diagnostics.OxLog
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import kotlinx.coroutines.CancellationException

@Composable
fun MarkdownFileView(source: FilePreviewSource, insets: PaddingValues) {
    var phase by remember(source.file) { mutableStateOf<MarkdownFilePhase>(MarkdownFilePhase.Loading) }
    LaunchedEffect(source.file) {
        phase = try {
            val document = source.readMarkdown()
            OxLog.info("MarkdownFileView.load", "filename" to source.file.name, "bytes" to document.byteCount)
            MarkdownFilePhase.Ready(document)
        } catch (error: CancellationException) {
            throw error
        } catch (error: Exception) {
            OxLog.error("MarkdownFileView.load", error, "filename" to source.file.name)
            MarkdownFilePhase.Failed(error.message.orEmpty())
        }
    }
    when (val current = phase) {
        MarkdownFilePhase.Loading -> Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) { CellularAutomatonLoader() }
        is MarkdownFilePhase.Ready -> Box(Modifier.fillMaxSize().verticalScroll(rememberScrollState()).padding(insets), contentAlignment = Alignment.TopCenter) {
            Column(Modifier.widthIn(max = OxSpacing.readable).fillMaxWidth().padding(start = OxSpacing.lg, end = OxSpacing.lg, top = OxSpacing.md, bottom = OxSpacing.xl)) {
                OxMarkdown(current.document.source, "file.${source.file.id}")
            }
        }
        is MarkdownFilePhase.Failed -> FileUnavailable(current.message)
    }
}

private sealed interface MarkdownFilePhase {
    data object Loading : MarkdownFilePhase
    data class Ready(val document: MarkdownFileDocument) : MarkdownFilePhase
    data class Failed(val message: String) : MarkdownFilePhase
}

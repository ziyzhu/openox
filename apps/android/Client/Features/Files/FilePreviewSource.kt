package ai.openox.ox.client.features.files

import ai.openox.ox.R
import ai.openox.ox.client.features.conversation.ConversationFileResolver
import ai.openox.ox.client.features.conversation.FileRef
import ai.openox.ox.client.ui.GlassCircleButton
import ai.openox.ox.diagnostics.OxLog
import ai.openox.ox.runtime.files.FileItem
import ai.openox.ox.runtime.files.FileLimits
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.Share
import androidx.compose.runtime.Composable
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.ui.res.stringResource
import java.nio.ByteBuffer
import java.nio.charset.CharacterCodingException
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.launch

val FileRef.kind: FileItem.Kind get() = FileItem(name).kind

private val FileRef.extension: String get() = name.substringAfterLast('.', "").lowercase()

val FileRef.isMarkdown: Boolean get() = extension in setOf("md", "markdown")

val FileRef.isSVG: Boolean get() = extension == "svg"

val FileRef.usesDedicatedPreview: Boolean get() = kind == FileItem.Kind.Html || isMarkdown

val FileRef.id: String get() = attachmentId ?: path ?: name

data class MarkdownFileDocument(val source: String, val byteCount: Int)

class FilePreviewSource(val file: FileRef, private val resolver: ConversationFileResolver?) {
    sealed class FileError(message: String) : Exception(message) {
        class Unavailable : FileError("File unavailable")
        class TooLarge(bytes: Int, limit: Int) : FileError("This file is too large to open (${bytes / 1024} KB; limit ${limit / 1024} KB).")
        class NotUTF8 : FileError("This file isn't UTF-8 text.")
        class UnsupportedType(name: String) : FileError("$name can't be opened as Markdown.")
    }

    val canShare: Boolean get() = resolver != null

    suspend fun read(): ByteArray {
        val data = (resolver ?: throw FileError.Unavailable()).read(file)
        if (data.size > FileLimits.FILE_BYTES) throw FileError.TooLarge(data.size, FileLimits.FILE_BYTES)
        return data
    }

    suspend fun readMarkdown(): MarkdownFileDocument {
        if (!file.isMarkdown) throw FileError.UnsupportedType(file.name)
        val data = read()
        return MarkdownFileDocument(text(data), data.size)
    }

    suspend fun readText(): String = text(read())

    private fun text(data: ByteArray): String {
        if (data.size > FileLimits.TEXT_BYTES) throw FileError.TooLarge(data.size, FileLimits.TEXT_BYTES)
        return try {
            Charsets.UTF_8.newDecoder().decode(ByteBuffer.wrap(data)).toString()
        } catch (_: CharacterCodingException) {
            throw FileError.NotUTF8()
        }
    }
}

@Composable
fun FileShareToolbarButton(source: FilePreviewSource, share: (String, ByteArray) -> Unit) {
    val scope = rememberCoroutineScope()
    GlassCircleButton(Icons.Outlined.Share, stringResource(R.string.share_file), "files.share.${source.file.id}", enabled = source.canShare) {
        scope.launch {
            try {
                share(source.file.name, source.read())
            } catch (error: CancellationException) {
                throw error
            } catch (error: Exception) {
                OxLog.error("FileShare.read", error, "file" to source.file.name)
            }
        }
    }
}

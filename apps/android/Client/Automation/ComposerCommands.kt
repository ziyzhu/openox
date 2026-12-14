package ai.openox.ox.client.automation

import ai.openox.ox.android.SharedContent
import ai.openox.ox.diagnostics.OxLog
import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.graphics.Bitmap
import android.graphics.Canvas
import android.text.Html
import androidx.core.content.FileProvider
import java.io.File
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import androidx.core.graphics.createBitmap

private const val SYSTEM_ORANGE = 0xFFFF9500.toInt()

private fun success(): JsonElement = JsonObject(emptyMap())

internal fun ClientAutomation.handleSetComposerDraft(prompt: String): JsonElement {
    val composer = composer ?: failure("composer unavailable")
    composer.replaceDraft(prompt)
    return success()
}

internal fun ClientAutomation.handleSetComposerMarkedText(): JsonElement = failure("composer text view unavailable")

internal fun ClientAutomation.handleGetComposerFormatting(): JsonElement = buildJsonObject {
    put("text", composer?.draft.orEmpty())
    put("hasForegroundColor", false)
    put("visibleHasOrangeForeground", false)
    put("visibleHasPrimaryForeground", false)
    put("visibleHasMarkedText", false)
}

internal fun ClientAutomation.handleSetPasteboardImage(context: Context): JsonElement {
    val bitmap = createBitmap(12, 12).also { Canvas(it).drawColor(SYSTEM_ORANGE) }
    val file = sharedFile(context, "pasteboard.png")
    runCatching { file.outputStream().use { bitmap.compress(Bitmap.CompressFormat.PNG, 100, it) } }.onFailure { failure("image encoding failed") }
    val uri = FileProvider.getUriForFile(context, "${context.packageName}.files", file)
    clipboard(context).setPrimaryClip(ClipData.newUri(context.contentResolver, "image", uri))
    OxLog.debug("ClientAutomation.pasteboard.image", "bytes" to file.length())
    return success()
}

internal fun ClientAutomation.handleSetPasteboardRichText(context: Context, prompt: String): JsonElement {
    val html = "<span style=\"color:#FF9500\">${Html.escapeHtml(prompt)}</span>"
    clipboard(context).setPrimaryClip(ClipData.newHtmlText("text", prompt, html))
    OxLog.debug("ClientAutomation.pasteboard.richText", "chars" to prompt.length)
    return success()
}

internal fun ClientAutomation.handleStageSharedNote(context: Context, prompt: String): JsonElement {
    val stage = stageShare ?: failure("share inbox unavailable")
    val file = runCatching { sharedFile(context, "Shared Note Test.md").apply { writeText(prompt) } }.getOrElse { failure(it.message ?: "note staging failed") }
    stage(SharedContent("", listOf(FileProvider.getUriForFile(context, "${context.packageName}.files", file))))
    OxLog.debug("ClientAutomation.share.stageNote", "chars" to prompt.length)
    return success()
}

internal fun ClientAutomation.handleSetEditDraft(prompt: String): JsonElement {
    val setEditDraft = setEditDraft ?: failure("editor unavailable")
    setEditDraft(prompt)
    return success()
}

private fun clipboard(context: Context) = context.getSystemService(ClipboardManager::class.java)

private fun sharedFile(context: Context, name: String): File = File(context.cacheDir, "shared").apply { mkdirs() }.resolve(name)

package ai.openox.ox.runtime.agent.modeladapters

import ai.openox.ox.diagnostics.OxLog
import ai.openox.ox.runtime.modelproviders.ModelDefinition
import ai.openox.ox.runtime.modelproviders.WireProtocol
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.put

/**
 * Replaces images a model cannot read with a recovery note that points at ox.vision.analyze, as iOS
 * FileReferenceAdapter, so text-only models get a usable explanation instead of a provider error.
 */
class FileReferenceAdapter(private val wireProtocol: WireProtocol? = null) : ModelAdapter {
    override val id = "lazy-file-reference"

    override fun transform(messages: List<JsonObject>, model: ModelDefinition): List<JsonObject>? {
        if (supportsImages(model)) return null
        var changed = false
        val out = messages.map { message ->
            val content = message["content"] as? JsonArray ?: return@map message
            if (content.none { (it as? JsonObject)?.text("type") == "image" }) return@map message
            changed = true
            JsonObject(message + ("content" to JsonArray(content.map { block ->
                val fields = block as? JsonObject
                if (fields?.text("type") != "image") block
                else buildJsonObject {
                    put("type", "text")
                    put("text", recovery(Kind.Image, "Source attachment: \"${fields.text("mimeType") ?: "image"}\". Use the source path or URL from the tool call."))
                }
            })))
        }
        if (!changed) return null
        OxLog.info("fileReferenceAdapter.omitted", "kind" to "image", "model" to model.id, "protocol" to wireProtocol?.name)
        return out
    }

    private fun supportsImages(model: ModelDefinition): Boolean = model.input?.contains("image") ?: true

    enum class Kind { Image, Pdf, Text, File }

    companion object {
        fun recovery(kind: Kind, source: String): String {
            val guidance = when (kind) {
                Kind.Pdf -> "PDF input is unavailable for this model. Use the read tool with the file reference/path to extract text, or ox.web.fetch for the source URL. Text extraction may omit diagrams or return no text for scanned pages."
                Kind.Image -> "Image input is unavailable for this model. Use ox.vision.analyze with the file reference/path for on-device OCR and classification, or switch to a model with image input when original pixels are needed."
                Kind.Text -> "The text attachment is not valid UTF-8. Use the read tool with the file reference/path or ox.web.fetch for the source URL; if decoding fails, request a UTF-8 export."
                Kind.File -> "Native input support for this binary format is unavailable or unverified for this model and transport. The read tool cannot decode this binary format. Use an attached service only if it supports extracting this format; otherwise explain the limitation and request a text, image, or PDF export, or a compatible model/provider."
            }
            return "Attachment omitted from this model request. Its contents are not included. $source $guidance Do not repeat ox.fs.attach for the same unsupported file. Use only available tools; if extraction is unavailable, explain the limitation instead of claiming to have read the file."
        }
    }

    private fun JsonObject.text(key: String) = (this[key] as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull
}

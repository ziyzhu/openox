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
        val omitted = mutableSetOf<Kind>()
        val out = messages.map { message ->
            val content = message["content"] as? JsonArray ?: return@map message
            val kinds = content.mapNotNull { block -> (block as? JsonObject)?.let { kind(it, model) } }
            if (kinds.isEmpty()) return@map message
            omitted += kinds
            JsonObject(message + ("content" to JsonArray(content.map { block ->
                val fields = block as? JsonObject
                val kind = fields?.let { kind(it, model) }
                if (kind == null) block
                else buildJsonObject {
                    put("type", "text")
                    put("text", recovery(kind, "Source attachment: \"${fields.text("mimeType") ?: "image"}\". Use the source path or URL from the tool call."))
                }
            })))
        }
        if (omitted.isEmpty()) return null
        omitted.forEach { OxLog.info("fileReferenceAdapter.omitted", "kind" to it.name.lowercase(), "model" to model.id, "protocol" to wireProtocol?.name) }
        return out
    }

    /** The kind of a media block this model cannot read, as iOS needsRecovery, or null when it can be sent. */
    private fun kind(block: JsonObject, model: ModelDefinition): Kind? {
        if (block.text("type") != "image") return null
        val pdf = block.text("mimeType") == "application/pdf"
        val input = model.input ?: return null
        return when {
            pdf && "pdf" !in input -> Kind.Pdf
            !pdf && "image" !in input -> Kind.Image
            else -> null
        }
    }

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

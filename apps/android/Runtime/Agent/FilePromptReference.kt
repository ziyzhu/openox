package ai.openox.ox.runtime.agent

import ai.openox.ox.platform.models.jsonString
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

/** How an attached file is named to the model, as iOS FilePromptReference. */
object FilePromptReference {
    fun text(filename: String, mimeType: String, path: String?): String = "Available file: " + buildJsonObject {
        put("filename", filename)
        put("mimeType", mimeType)
        path?.let { put("path", it) }
    }.jsonString()
}

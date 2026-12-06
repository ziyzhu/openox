package ai.openox.ox.runtime.agent

import ai.openox.ox.diagnostics.OxLog
import ai.openox.ox.runtime.agent.modeladapters.OnDeviceVisionAnalyzer
import ai.openox.ox.runtime.conversations.OxTools
import ai.openox.ox.runtime.files.ImagePreparer
import ai.openox.ox.runtime.vm.OxFunctionError
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.put

/** ox.vision.analyze: on-device OCR and labels for an image file, as iOS Conversation.analyzeVision. */
internal suspend fun OxTools.analyzeVision(conversation: Int, arguments: JsonObject): JsonElement {
    val raw = (arguments["source"] as? JsonPrimitive)?.contentOrNull?.trim().orEmpty().ifEmpty { throw OxFunctionError("invalid_arguments", "Provide source") }
    val source = (resolvedFiles(conversation, "read", buildJsonObject { put("path", raw); arguments["purpose"]?.let { put("purpose", it) } })["path"] as? JsonPrimitive)?.contentOrNull ?: raw
    val (filename, mimeType, data) = media(conversation, source)
    if (!mimeType.startsWith("image/")) throw OxFunctionError("invalid_arguments", "ox.vision.analyze: file is not an image: $source")
    runCatching { ImagePreparer.inspect(data) }.getOrElse { throw OxFunctionError("invalid_image", it.message ?: "The image is invalid") }
    val analysis = OnDeviceVisionAnalyzer.analyze(data) ?: throw OxFunctionError("analysis_failed", "ox.vision.analyze: image could not be analyzed: $source")
    OxLog.info("bridge.vision.analyze", "path" to source, "bytes" to data.size)
    return analysis.json(filename, mimeType)
}

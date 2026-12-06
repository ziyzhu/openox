package ai.openox.ox.runtime.agent.modeladapters

import ai.openox.ox.diagnostics.OxLog
import android.graphics.BitmapFactory
import com.google.android.gms.tasks.Task
import com.google.mlkit.vision.common.InputImage
import com.google.mlkit.vision.label.ImageLabeling
import com.google.mlkit.vision.label.defaults.ImageLabelerOptions
import com.google.mlkit.vision.text.TextRecognition
import com.google.mlkit.vision.text.latin.TextRecognizerOptions
import kotlin.coroutines.resume
import kotlin.math.roundToInt
import kotlinx.coroutines.async
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.addJsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonArray

/** On-device OCR and image classification with ML Kit (iOS uses Vision), with the same limits and output shape. */
object OnDeviceVisionAnalyzer {
    data class Analysis(val width: Int, val height: Int, val text: String, val truncated: Boolean, val labels: List<Pair<String, Float>>) {
        fun json(filename: String, mimeType: String): JsonObject = buildJsonObject {
            put("filename", filename)
            put("mimeType", mimeType)
            put("pixelWidth", width)
            put("pixelHeight", height)
            put("recognizedText", text)
            put("recognizedTextTruncated", truncated)
            putJsonArray("classifications") {
                labels.forEach { (label, confidence) ->
                    addJsonObject {
                        put("label", label)
                        put("confidence", (confidence * 1_000).roundToInt() / 1_000.0)
                    }
                }
            }
            put("processing", "on-device")
        }
    }

    private const val MAX_TEXT = 20_000
    private const val MIN_CONFIDENCE = 0.15f
    private const val MAX_LABELS = 12

    suspend fun analyze(data: ByteArray): Analysis? = coroutineScope {
        val bitmap = BitmapFactory.decodeByteArray(data, 0, data.size) ?: return@coroutineScope null
        val image = InputImage.fromBitmap(bitmap, 0)
        val text = async {
            val recognizer = TextRecognition.getClient(TextRecognizerOptions.DEFAULT_OPTIONS)
            try {
                await(recognizer.process(image))?.textBlocks?.map { it.text }?.filter { it.isNotEmpty() }?.joinToString("\n").orEmpty()
            } finally {
                recognizer.close()
            }
        }
        val labels = async {
            val labeler = ImageLabeling.getClient(ImageLabelerOptions.DEFAULT_OPTIONS)
            try {
                await(labeler.process(image)).orEmpty().filter { it.confidence >= MIN_CONFIDENCE }.take(MAX_LABELS).map { it.text to it.confidence }
            } finally {
                labeler.close()
            }
        }
        val recognized = text.await()
        val bounded = recognized.take(MAX_TEXT)
        Analysis(bitmap.width, bitmap.height, bounded, bounded.length < recognized.length, labels.await()).also {
            OxLog.info("vision.analyze", "size" to "${it.width}x${it.height}", "textChars" to it.text.length, "labels" to it.labels.size)
        }
    }

    private suspend fun <T> await(task: Task<T>): T? = suspendCancellableCoroutine { continuation ->
        task.addOnSuccessListener { continuation.resume(it) }
        task.addOnFailureListener { error ->
            OxLog.warning("vision.task.failed", "message" to error.message)
            continuation.resume(null)
        }
    }
}

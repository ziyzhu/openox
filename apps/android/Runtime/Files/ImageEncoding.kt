package ai.openox.ox.runtime.files

import android.graphics.Bitmap
import android.graphics.BitmapFactory
import androidx.core.graphics.scale
import java.io.ByteArrayOutputStream
import kotlin.math.max
import kotlin.math.roundToInt

/** A model-ready image: downsampled to the model's maximum dimension and re-encoded, as iOS ImagePreparer. */
data class PreparedImage(val data: ByteArray, val mimeType: String, val width: Int, val height: Int) {
    val fileExtension: String get() = if (mimeType == "image/png") "png" else "jpg"
}

class ImagePreparationError(message: String) : Exception(message)

object ImagePreparer {
    const val MAX_DIMENSION = 1568
    const val MAX_PIXELS = 40_000_000L

    data class Inspection(val mimeType: String, val width: Int, val height: Int)

    fun inspect(data: ByteArray): Inspection {
        val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
        BitmapFactory.decodeByteArray(data, 0, data.size, bounds)
        val mimeType = bounds.outMimeType
        if (bounds.outWidth <= 0 || bounds.outHeight <= 0 || mimeType == null || mimeType !in SUPPORTED) throw ImagePreparationError("The image is invalid or unsupported")
        if (bounds.outWidth.toLong() * bounds.outHeight > MAX_PIXELS) throw ImagePreparationError("The image exceeds 40 megapixels")
        return Inspection(mimeType, bounds.outWidth, bounds.outHeight)
    }

    /** Downsamples to [MAX_DIMENSION] and keeps PNG for images with transparency, JPEG otherwise. */
    fun prepare(data: ByteArray): PreparedImage {
        val inspection = inspect(data)
        val longest = max(inspection.width, inspection.height)
        var sample = 1
        while (longest / (sample * 2) >= MAX_DIMENSION) sample *= 2
        val decoded = BitmapFactory.decodeByteArray(data, 0, data.size, BitmapFactory.Options().apply { inSampleSize = sample })
            ?: throw ImagePreparationError("The image could not be decoded")
        return prepare(decoded)
    }

    fun prepare(bitmap: Bitmap): PreparedImage {
        val scale = minOf(1.0, MAX_DIMENSION.toDouble() / max(bitmap.width, bitmap.height))
        val scaled = if (scale < 1.0) bitmap.scale((bitmap.width * scale).roundToInt().coerceAtLeast(1), (bitmap.height * scale).roundToInt().coerceAtLeast(1)) else bitmap
        val png = scaled.hasAlpha()
        val bytes = ByteArrayOutputStream().also { scaled.compress(if (png) Bitmap.CompressFormat.PNG else Bitmap.CompressFormat.JPEG, JPEG_QUALITY, it) }.toByteArray()
        return PreparedImage(bytes, if (png) "image/png" else "image/jpeg", scaled.width, scaled.height)
    }

    private const val JPEG_QUALITY = 85
    private val SUPPORTED = setOf("image/jpeg", "image/png", "image/gif", "image/webp", "image/heic", "image/heif")
}

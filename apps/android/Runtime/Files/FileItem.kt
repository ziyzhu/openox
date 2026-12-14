package ai.openox.ox.runtime.files

import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

/**
 * A file referenced by a conversation, as iOS FileItem. Android files live in the durable store, so an item is
 * its stored name plus the virtual path the agent and client use; there is no local URL.
 */
data class FileItem(val fileName: String, val virtualPath: String? = null, val availability: Availability = Availability.Local) {
    enum class Availability(val raw: String) { Local("local"), CloudOnly("cloudOnly"), Downloading("downloading"), Unavailable("unavailable") }

    enum class Kind { Image, Pdf, Text, Html, File }

    val id: String get() = fileName
    val displayName: String get() = (virtualPath ?: fileName).substringAfterLast('/')

    val kind: Kind get() = when (displayName.substringAfterLast('.', "").lowercase()) {
        "html", "htm" -> Kind.Html
        "png", "jpg", "jpeg", "gif", "webp", "heic", "bmp" -> Kind.Image
        "pdf" -> Kind.Pdf
        "txt", "md", "markdown", "json", "csv", "js", "ts", "kt", "swift", "py", "xml", "yaml", "yml", "log" -> Kind.Text
        else -> Kind.File
    }

    fun updatingAvailability(next: Availability) = copy(availability = next)

    /**
     * The transcript form. iOS encodes the stored name only; Android also sends the virtual path because the client
     * downloads conversation attachments by path.
     */
    fun json(): JsonObject = buildJsonObject {
        put("fileName", fileName)
        virtualPath?.let { put("virtualPath", it) }
        if (availability != Availability.Local) put("availability", availability.raw)
    }
}

/** Byte and size limits for files, as iOS FileLimits. */
object FileLimits {
    const val TEXT_BYTES = 200 * 1024
    const val PDF_BYTES = 32 * 1024 * 1024
    const val FILE_BYTES = 32 * 1024 * 1024
}

sealed class FileError(message: String) : Exception(message) {
    class InvalidFilename(name: String) : FileError(ai.openox.ox.platform.models.L10n.string("Invalid filename: %@").replace("%@", name))
    class TextNotUTF8 : FileError(ai.openox.ox.platform.models.L10n.string("Text file isn't UTF-8."))
    class TextTooLarge(bytes: Int, limit: Int) : FileError(ai.openox.ox.platform.models.L10n.string("Text file too large (%lld bytes; limit %lld).").replaceFirst("%lld", "$bytes").replaceFirst("%lld", "$limit"))
    class FileTooLarge(bytes: Long, limit: Long) : FileError(ai.openox.ox.platform.models.L10n.string("File too large (%lld bytes; limit %lld).").replaceFirst("%lld", "$bytes").replaceFirst("%lld", "$limit"))
}

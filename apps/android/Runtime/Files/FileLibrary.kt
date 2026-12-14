package ai.openox.ox.runtime.files

import java.nio.ByteBuffer
import java.nio.charset.CharacterCodingException
import java.nio.charset.CodingErrorAction
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.put

object FileLibrary {
    data class ListOptions(val query: String = "", val limit: Int = 50)

    data class ReadOptions(val maxBytes: Int? = null, val maxPages: Int? = null)

    data class Listing(val items: List<FileItem>, val truncated: Boolean)

    data class Read(val text: String?, val truncated: Boolean, val unsupported: String?) {
        fun json(): JsonObject = buildJsonObject {
            put("text", text)
            put("truncated", truncated)
            put("unsupported", unsupported)
        }
    }

    fun list(files: List<FileItem>, options: ListOptions): Listing {
        val matching = files.filter { options.query.isEmpty() || it.fileName.contains(options.query, ignoreCase = true) }
            .sortedWith(compareBy(String.CASE_INSENSITIVE_ORDER) { it.fileName })
        val limit = options.limit.coerceIn(1, 100)
        return Listing(matching.take(limit), matching.size > limit)
    }

    fun readText(data: ByteArray, options: ReadOptions): Read {
        if (data.size > FileLimits.FILE_BYTES) throw FileError.FileTooLarge(data.size.toLong(), FileLimits.FILE_BYTES.toLong())
        val maxBytes = options.maxBytes?.coerceIn(1, FileLimits.FILE_BYTES) ?: FileLimits.FILE_BYTES
        val full = utf8(data) ?: throw FileError.TextNotUTF8()
        if (data.size <= maxBytes) return Read(full, false, null)
        var end = maxBytes
        while (end < data.size && data[end].toInt() and 0xC0 == 0x80) end -= 1
        return Read(utf8(data.copyOf(end)) ?: throw FileError.TextNotUTF8(), true, null)
    }

    fun readOptions(value: JsonElement?): ReadOptions {
        val values = value as? JsonObject ?: return ReadOptions()
        return ReadOptions(
            maxBytes = values["maxBytes"]?.let { int(it, FileLimits.FILE_BYTES) },
            maxPages = values["maxPages"]?.let { int(it, Int.MAX_VALUE) },
        )
    }

    private fun int(candidate: JsonElement, default: Int): Int {
        val primitive = candidate as? JsonPrimitive ?: return default
        return primitive.intOrNull ?: primitive.contentOrNull?.toIntOrNull() ?: default
    }

    private fun utf8(data: ByteArray): String? = try {
        Charsets.UTF_8.newDecoder().onMalformedInput(CodingErrorAction.REPORT).onUnmappableCharacter(CodingErrorAction.REPORT).decode(ByteBuffer.wrap(data)).toString()
    } catch (_: CharacterCodingException) {
        null
    }
}

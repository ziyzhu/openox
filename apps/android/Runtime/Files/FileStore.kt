package ai.openox.ox.runtime.files

import java.text.Normalizer

object FileStore {
    private const val SAVED_INDEX_NAME = ".saved.json"
    private val forbidden = Regex("[/:\\p{Cntrl}]")

    fun sanitizedFilename(suggestedName: String): String {
        val normalized = Normalizer.normalize(suggestedName, Normalizer.Form.NFC)
        var value = normalized.split(forbidden).joinToString(" ").trim()
        if (value.isEmpty() || value == "." || value == "..") value = "File"
        if (value.length > 180) value = value.take(180)
        return value
    }

    fun numberedFilenames(name: String, limit: Int = 99): List<String> {
        val extension = name.substringAfterLast('.', "").takeIf { name.lastIndexOf('.') > 0 }.orEmpty()
        val stem = if (extension.isEmpty()) name else name.dropLast(extension.length + 1)
        return (2..limit).map { if (extension.isEmpty()) "$stem $it" else "$stem $it.$extension" }
    }

    fun validatedFilename(name: String): String {
        val normalized = Normalizer.normalize(name, Normalizer.Form.NFC)
        if (name.isEmpty() || name == "." || name == ".." || name.equals(SAVED_INDEX_NAME, ignoreCase = true) || forbidden.containsMatchIn(name)) {
            throw FileError.InvalidFilename(name)
        }
        return normalized
    }
}

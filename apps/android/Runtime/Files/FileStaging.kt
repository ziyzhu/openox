package ai.openox.ox.runtime.files

import ai.openox.ox.diagnostics.OxLog
import java.io.File
import java.io.IOException
import java.nio.file.Files
import java.nio.file.attribute.BasicFileAttributes
import java.util.UUID

object FileStaging {
    fun uniqueURL(parent: File, prefix: String): File = File(parent, ".$prefix-${UUID.randomUUID().toString().uppercase()}")

    fun createDirectory(parent: File, prefix: String): File {
        val url = uniqueURL(parent, prefix)
        if (!url.mkdir()) throw IOException("Could not create ${url.name}")
        return url
    }

    fun cleanupStale(parent: File, prefix: String, olderThanMs: Long) {
        val now = System.currentTimeMillis()
        parent.listFiles().orEmpty().filter { it.name.startsWith(".$prefix-") }.forEach { entry ->
            val created = runCatching { Files.readAttributes(entry.toPath(), BasicFileAttributes::class.java).creationTime().toMillis() }.getOrNull() ?: return@forEach
            if (now - created > olderThanMs) cleanup(entry, prefix)
        }
    }

    fun cleanup(url: File, operation: String) {
        if (!url.exists()) return
        if (!url.deleteRecursively()) OxLog.error("FileStaging.cleanup", "operation" to operation, "item" to url.name, "outcome" to "failed")
    }
}

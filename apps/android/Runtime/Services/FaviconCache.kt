package ai.openox.ox.runtime.services

import ai.openox.ox.diagnostics.LogPrivacy
import ai.openox.ox.diagnostics.OxLog
import java.io.File
import java.security.MessageDigest
import java.util.concurrent.ConcurrentHashMap

/** Icon bytes kept in memory and on disk for a week, refreshed when stale, as iOS FaviconCache. */
class FaviconCache(private val directory: File) {
    private sealed interface Stored {
        data object Missing : Stored
        class Stale(val data: ByteArray) : Stored
        class Fresh(val data: ByteArray) : Stored
    }

    private val memory = ConcurrentHashMap<String, ByteArray>()

    suspend fun data(key: String, load: suspend () -> ByteArray?): ByteArray? {
        memory[key]?.let { return it }
        val file = file(key)
        return when (val stored = stored(file)) {
            is Stored.Fresh -> stored.data.also { memory[key] = it }
            is Stored.Stale -> (load()?.let { store(it, file) } ?: stored.data).also { memory[key] = it }
            Stored.Missing -> load()?.let { store(it, file) }?.also { memory[key] = it }
        }
    }

    fun cached(key: String): ByteArray? = memory[key] ?: when (val stored = stored(file(key))) {
        is Stored.Fresh -> stored.data.also { memory[key] = it }
        is Stored.Stale -> stored.data
        Stored.Missing -> null
    }

    fun isLoaded(key: String): Boolean = memory.containsKey(key)

    private fun file(key: String) = File(directory, fileName(key))

    private fun stored(file: File): Stored {
        val data = runCatching { file.readBytes() }.getOrNull()?.takeIf { it.isNotEmpty() } ?: return Stored.Missing
        val age = (System.currentTimeMillis() - file.lastModified()) / 1_000
        OxLog.info("Service.icon.disk", "file" to file.name.take(12), "age" to age, "bytes" to data.size)
        return if (age < MAX_AGE_SECONDS) Stored.Fresh(data) else Stored.Stale(data)
    }

    private fun store(data: ByteArray, file: File): ByteArray {
        try {
            directory.mkdirs()
            val staged = File(directory, ".${file.name}.tmp")
            staged.writeBytes(data)
            if (!staged.renameTo(file)) throw java.io.IOException("Could not replace ${file.name}")
            OxLog.info("Service.icon.stored", "file" to file.name.take(12), "bytes" to data.size)
        } catch (error: java.io.IOException) {
            OxLog.error("Service.icon.storeFailed", "error" to LogPrivacy.text(error.message.orEmpty()))
        }
        return data
    }

    private companion object {
        const val MAX_AGE_SECONDS = 7L * 24 * 60 * 60

        fun fileName(key: String): String = MessageDigest.getInstance("SHA-256").digest(key.toByteArray()).joinToString("") { "%02x".format(it) } + ".png"
    }
}

package ai.openox.ox.runtime.services.repository

import ai.openox.ox.diagnostics.OxLog
import java.io.File
import java.util.UUID
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json

/** Repositories connected from granted folders, stored as iOS mounted-repositories.json (version 1). */
class MountedRepositoryStore(private val file: File) {
    @Serializable
    data class Record(val id: String, val grantID: String, val relativePath: List<String>, val isEnabled: Boolean)

    @Serializable
    private data class Document(val version: Int, val repositories: List<Record>)

    private var document: Result<Document> = load()

    private fun load(): Result<Document> = runCatching {
        if (!file.isFile) return@runCatching Document(1, emptyList())
        if (file.length() > 512_000) throw IllegalStateException("Mounted repository settings are too large")
        val decoded = JSON.decodeFromString(Document.serializer(), file.readText())
        val ids = decoded.repositories.map { runCatching { UUID.fromString(it.id) }.getOrNull() }
        if (decoded.version != 1 || decoded.repositories.size > LIMIT || ids.any { it == null } || ids.toSet().size != ids.size) {
            throw IllegalStateException("Unsupported mounted repository settings; use the version that last saved them or a newer build")
        }
        decoded
    }.onFailure { OxLog.error("mountedRepositories.unavailable", "message" to it.message) }

    @Synchronized
    fun records(): List<Record> = document.getOrThrow().repositories

    @Synchronized
    fun connect(grantID: String, relativePath: List<String>): Record {
        val current = document.getOrThrow()
        current.repositories.firstOrNull { it.grantID == grantID && it.relativePath == relativePath }?.let { return it }
        if (current.repositories.size >= LIMIT) throw IllegalStateException("Mounted repository limit reached")
        val record = Record(UUID.randomUUID().toString().lowercase(), grantID, relativePath, true)
        save(current.copy(repositories = current.repositories + record))
        return record
    }

    @Synchronized
    fun disconnect(id: String) {
        val current = document.getOrThrow()
        if (current.repositories.none { it.id == id }) throw IllegalStateException("Unknown mounted repository")
        save(current.copy(repositories = current.repositories.filterNot { it.id == id }))
    }

    @Synchronized
    fun setEnabled(id: String, enabled: Boolean) {
        val current = document.getOrThrow()
        if (current.repositories.none { it.id == id }) throw IllegalStateException("Unknown mounted repository")
        save(current.copy(repositories = current.repositories.map { if (it.id == id) it.copy(isEnabled = enabled) else it }))
    }

    private fun save(updated: Document) {
        Repository.atomicWrite(file, JSON.encodeToString(Document.serializer(), updated))
        document = Result.success(updated)
        OxLog.info("mountedRepositories.saved", "count" to updated.repositories.size)
    }

    private companion object {
        const val LIMIT = 256
        val JSON = Json { ignoreUnknownKeys = true }
    }
}

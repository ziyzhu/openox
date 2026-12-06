package ai.openox.ox.runtime.services.native

import androidx.core.net.toUri
import ai.openox.ox.diagnostics.OxLog
import android.content.ContentResolver
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.provider.DocumentsContract
import java.io.File
import java.text.Normalizer
import java.time.Instant
import java.util.UUID
import kotlinx.serialization.Serializable
import kotlinx.serialization.builtins.ListSerializer
import kotlinx.serialization.json.Json

class DeviceFolderStore(private val context: Context, private val file: File) {
    @Serializable
    data class Grant(val id: String, val name: String, val uri: String, val createdAt: String, val profileId: String?)

    class Entry(val name: String, val documentId: String, val directory: Boolean, val size: Long, val modified: Long)

    class StoreError(message: String) : Exception(message)

    private val json = Json {
        prettyPrint = true
        ignoreUnknownKeys = true
    }
    private val lock = Any()
    private var cached: List<Grant>? = null

    val grants: List<Grant>
        get() = synchronized(lock) {
            cached ?: runCatching { json.decodeFromString(ListSerializer(Grant.serializer()), file.readText()) }.getOrDefault(emptyList()).also { cached = it }
        }

    fun grants(profileId: String?): List<Grant> = if (profileId == null) emptyList() else grants.filter { it.profileId == profileId }

    fun add(tree: Uri, profileId: String): Grant {
        context.contentResolver.takePersistableUriPermission(tree, Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_GRANT_WRITE_URI_PERMISSION)
        val name = displayName(tree, DocumentsContract.getTreeDocumentId(tree)) ?: "Folder"
        val grant = Grant("${slug(name).take(48)}-${UUID.randomUUID().toString().lowercase()}", name, tree.toString(), Instant.now().toString(), profileId)
        persist((grants + grant).sortedBy { it.name.lowercase() })
        OxLog.info("deviceFolders.add", "id" to grant.id)
        return grant
    }

    fun remove(id: String, profileId: String) {
        val grant = requireGrant(id, profileId)
        persist(grants.filter { it.id != id })
        runCatching { context.contentResolver.releasePersistableUriPermission(grant.uri.toUri(), Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_GRANT_WRITE_URI_PERMISSION) }
        OxLog.info("deviceFolders.remove", "id" to id)
    }

    fun assign(id: String, profileId: String) {
        val grant = grants.firstOrNull { it.id == id } ?: throw StoreError("Folder $id is not granted on this device")
        if (grant.profileId != null) throw StoreError("${grant.name} belongs to another Profile")
        persist(grants.map { if (it.id == id) it.copy(profileId = profileId) else it })
        OxLog.info("deviceFolders.assign", "id" to id)
    }

    fun requireGrant(id: String, profileId: String?): Grant {
        val grant = grants.firstOrNull { it.id == id } ?: throw StoreError("Folder $id is not granted on this device")
        if (profileId == null || grant.profileId != profileId) throw StoreError("${grant.name} is not granted to this Profile")
        return grant
    }

    fun resolve(grant: Grant, components: List<String>): String? {
        val tree = grant.uri.toUri()
        var document = DocumentsContract.getTreeDocumentId(tree)
        for (component in components) {
            document = children(tree, document).firstOrNull { it.name == component }?.documentId ?: return null
        }
        return document
    }

    fun children(tree: Uri, documentId: String): List<Entry> {
        val uri = DocumentsContract.buildChildDocumentsUriUsingTree(tree, documentId)
        return context.contentResolver.query(uri, COLUMNS, null, null, null)?.use { cursor ->
            buildList {
                while (cursor.moveToNext()) {
                    add(Entry(cursor.getString(1), cursor.getString(0), cursor.getString(2) == DocumentsContract.Document.MIME_TYPE_DIR, cursor.getLong(3), cursor.getLong(4)))
                }
            }
        }.orEmpty()
    }

    fun entry(tree: Uri, documentId: String): Entry? {
        val uri = DocumentsContract.buildDocumentUriUsingTree(tree, documentId)
        return context.contentResolver.query(uri, COLUMNS, null, null, null)?.use { cursor ->
            if (!cursor.moveToFirst()) null
            else Entry(cursor.getString(1), cursor.getString(0), cursor.getString(2) == DocumentsContract.Document.MIME_TYPE_DIR, cursor.getLong(3), cursor.getLong(4))
        }
    }

    fun read(tree: Uri, documentId: String): ByteArray =
        context.contentResolver.openInputStream(DocumentsContract.buildDocumentUriUsingTree(tree, documentId))?.use { it.readBytes() }
            ?: throw StoreError("Could not open the file")

    fun write(tree: Uri, parent: String, name: String, existing: String?, bytes: ByteArray): String {
        val resolver: ContentResolver = context.contentResolver
        val document = existing ?: DocumentsContract.createDocument(resolver, DocumentsContract.buildDocumentUriUsingTree(tree, parent), MIME_BINARY, name)
            ?.let(DocumentsContract::getDocumentId) ?: throw StoreError("Could not create $name")
        resolver.openOutputStream(DocumentsContract.buildDocumentUriUsingTree(tree, document), "wt")?.use { it.write(bytes) } ?: throw StoreError("Could not write $name")
        return document
    }

    fun delete(tree: Uri, documentId: String) {
        if (!DocumentsContract.deleteDocument(context.contentResolver, DocumentsContract.buildDocumentUriUsingTree(tree, documentId))) throw StoreError("Could not delete the file")
    }

    fun mkdir(tree: Uri, parent: String, name: String): String =
        DocumentsContract.createDocument(context.contentResolver, DocumentsContract.buildDocumentUriUsingTree(tree, parent), DocumentsContract.Document.MIME_TYPE_DIR, name)
            ?.let(DocumentsContract::getDocumentId) ?: throw StoreError("Could not create $name")

    private fun displayName(tree: Uri, documentId: String): String? = entry(tree, documentId)?.name

    private fun persist(updated: List<Grant>) = synchronized(lock) {
        file.parentFile?.mkdirs()
        val staged = File(file.parentFile, "${file.name}.tmp")
        staged.writeText(json.encodeToString(ListSerializer(Grant.serializer()), updated))
        if (!staged.renameTo(file)) throw StoreError("Could not save folder access")
        cached = updated
    }

    private fun slug(value: String): String {
        val folded = Normalizer.normalize(value, Normalizer.Form.NFD).replace(Regex("\\p{M}+"), "").lowercase()
        return folded.split(Regex("[^\\p{L}\\p{N}]+")).filter { it.isNotEmpty() }.joinToString("-").ifEmpty { "folder" }
    }

    private companion object {
        const val MIME_BINARY = "application/octet-stream"
        val COLUMNS = arrayOf(
            DocumentsContract.Document.COLUMN_DOCUMENT_ID, DocumentsContract.Document.COLUMN_DISPLAY_NAME,
            DocumentsContract.Document.COLUMN_MIME_TYPE, DocumentsContract.Document.COLUMN_SIZE, DocumentsContract.Document.COLUMN_LAST_MODIFIED,
        )
    }
}

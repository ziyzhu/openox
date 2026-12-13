package ai.openox.ox.runtime.profile

import ai.openox.ox.diagnostics.OxLog
import ai.openox.ox.runtime.LocalHost
import ai.openox.ox.runtime.files.FileStaging
import android.content.Context
import android.net.Uri
import android.provider.DocumentsContract
import androidx.sqlite.driver.bundled.BundledSQLiteDriver
import java.io.File
import java.nio.file.Files
import java.nio.file.LinkOption
import kotlin.coroutines.coroutineContext
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

object ProfilePackage {
    const val maximumEntries = 10_000
    sealed class Failure(message: String) : Exception(message) {
        class Invalid : Failure("This isn't a valid Profile backup.")
        class Unsupported : Failure("This Profile backup requires a different version of Ox.")
        class TooLarge : Failure("Profile copies must contain fewer than 10,000 files.")
        class UnsafeFile : Failure("Profile backups cannot contain symbolic links or special files.")
    }

    suspend fun export(profile: Profile, to: File, progress: (Double) -> Unit = {}) = withContext(Dispatchers.IO) {
        val started = System.nanoTime()
        val config = ProfileIO.readConfig(profile.root)?.takeIf { it.version == ProfileIO.CURRENT_VERSION } ?: throw Failure.Unsupported()
        if (!to.mkdir()) throw Failure.Invalid()
        var copied = 0
        var bytes = 0L
        try {
            val sources = listOf(profile.root to to, profile.stateRoot to File(to, ".ox"))
            for ((index, source) in sources.withIndex()) {
                val (root, target) = source
                if (Files.isSymbolicLink(root.toPath())) throw Failure.UnsafeFile()
                val entries = mutableListOf<File>()
                root.walkTopDown().onEnter { directory ->
                    val relative = directory.relativeTo(root).invariantSeparatorsPath
                    val included = directory == root || include(relative, index == 1)
                    if (included && Files.isSymbolicLink(directory.toPath())) throw Failure.UnsafeFile()
                    included
                }.filter { it != root && include(it.relativeTo(root).invariantSeparatorsPath, index == 1) }.forEach { file ->
                    if (copied + entries.size >= maximumEntries - 1) throw Failure.TooLarge()
                    entries.add(file)
                }
                target.mkdirs()
                for ((entryIndex, file) in entries.withIndex()) {
                    coroutineContext.ensureActive()
                    if (Files.isSymbolicLink(file.toPath())) throw Failure.UnsafeFile()
                    val destination = File(target, file.relativeTo(root).path)
                    if (Files.isDirectory(file.toPath(), LinkOption.NOFOLLOW_LINKS)) destination.mkdirs()
                    else {
                        if (!Files.isRegularFile(file.toPath(), LinkOption.NOFOLLOW_LINKS)) throw Failure.UnsafeFile()
                        destination.parentFile?.mkdirs()
                        if (index == 1 && file.name == "state.sqlite") {
                            BundledSQLiteDriver().open(file.absolutePath).use { database ->
                                database.prepare("PRAGMA busy_timeout=10000").use { it.step() }
                                database.prepare("VACUUM INTO ?").use { statement -> statement.bindText(1, destination.absolutePath); statement.step() }
                            }
                        } else file.copyTo(destination)
                        bytes += destination.length()
                    }
                    copied++
                    progress(0.2 + 0.75 * (index + (entryIndex + 1).toDouble() / maxOf(1, entries.size)) / 2)
                }
            }
            if (!File(to, ".ox/state.sqlite").isFile) {
                OxLog.error("ProfilePackage.export", "missingDatabase" to true, "profile" to profile.id, "entries" to copied)
                throw Failure.Invalid()
            }
            ProfileIO.writeConfig(config.copy(contentDirectory = null), to)
            progress(1.0)
            OxLog.info("ProfilePackage.export", "profile" to profile.id, "entries" to copied, "bytes" to bytes, "seconds" to (System.nanoTime() - started) / 1e9)
        } catch (error: Exception) {
            FileStaging.cleanup(to, "profile-export")
            throw error
        }
    }

    private fun include(relative: String, state: Boolean): Boolean {
        val first = relative.substringBefore('/')
        return if (state) first in setOf("state.sqlite", "service-repositories.json", "logs.jsonl", "payloads", "policy.json", "services.json", "providers.json", "remote-agents.json")
        else first !in setOf(".ox", "profile.json", "state.sqlite", "payloads", "staging") && !first.startsWith("state.sqlite-") && !first.startsWith(".ox-stage-")
    }

    suspend fun saveCopy(context: Context, source: File, parent: Uri) = withContext(Dispatchers.IO) {
        val resolver = context.contentResolver
        val root = DocumentsContract.buildDocumentUriUsingTree(parent, DocumentsContract.getTreeDocumentId(parent))
        val folder = DocumentsContract.createDocument(resolver, root, DocumentsContract.Document.MIME_TYPE_DIR, source.name) ?: throw Failure.Invalid()
        suspend fun copy(directory: File, target: Uri) {
            for (file in directory.listFiles().orEmpty()) {
                coroutineContext.ensureActive()
                val child = DocumentsContract.createDocument(resolver, target, if (file.isDirectory) DocumentsContract.Document.MIME_TYPE_DIR else "application/octet-stream", file.name) ?: throw Failure.Invalid()
                if (file.isDirectory) copy(file, child) else resolver.openOutputStream(child, "wt")?.use { out -> file.inputStream().use { it.copyTo(out) } } ?: throw Failure.Invalid()
            }
        }
        copy(source, folder)
    }
}

internal suspend fun LocalHost.exportProfile(parent: Uri, progress: (Double) -> Unit = {}) = withContext(serial) {
    profile.await()
    runtime.command(buildJsonObject { put("action", "profileExportCheck") })
    ProfilePackage.exportCopy(application, profile(), parent, progress)
}

/** Exports [profile] into a new folder under the chosen document tree, as iOS StorageRoot.exportProfile. */
internal suspend fun ProfilePackage.exportCopy(context: Context, profile: Profile, parent: Uri, progress: (Double) -> Unit = {}) {
    val staging = FileStaging.createDirectory(context.cacheDir, "profile-export")
    try {
        val copy = File(staging, "${profile.name}-${java.time.LocalDate.now()}")
        export(profile, copy, progress)
        saveCopy(context, copy, parent)
    } finally { FileStaging.cleanup(staging, "profile-export") }
}

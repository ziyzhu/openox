package ai.openox.ox.runtime.durable

import ai.openox.ox.diagnostics.OxLog
import android.system.ErrnoException
import android.system.Os
import android.system.OsConstants
import android.system.StructStat
import java.io.File
import java.io.InputStream
import java.security.MessageDigest

object DurableFiles {
    const val STORED_BYTES = 2L * 1024 * 1024 * 1024

    fun regular(file: File): StructStat? = try {
        Os.lstat(file.path).takeIf { OsConstants.S_ISREG(it.st_mode) && it.st_nlink == 1L }
    } catch (_: ErrnoException) {
        null
    }

    fun stat(file: File): StructStat? = try {
        Os.lstat(file.path)
    } catch (error: ErrnoException) {
        if (error.errno == OsConstants.ENOENT) null else throw error
    }

    fun sha256(input: InputStream, size: Long): String {
        val hash = MessageDigest.getInstance("SHA-256")
        val buffer = ByteArray(128 * 1024)
        var remaining = size
        while (remaining > 0) {
            val read = input.read(buffer, 0, minOf(buffer.size.toLong(), remaining).toInt())
            if (read <= 0) throw DurableFileError("File was truncated")
            hash.update(buffer, 0, read)
            remaining -= read
        }
        return DurablePayloadWriter.hex(hash.digest())
    }

    fun renameExclusive(source: File, target: File) {
        if (stat(target) != null) throw ErrnoException("rename", OsConstants.EEXIST)
        Os.rename(source.path, target.path)
    }

    fun syncDirectory(directory: File) {
        val fd = Os.open(directory.path, OsConstants.O_RDONLY, 0)
        try {
            Os.fsync(fd)
        } finally {
            Os.close(fd)
        }
    }
}

class DurableFileDirectory(private val root: File, private val stateRoot: File = root, private val privateContent: Boolean = false) {
    private fun failure(message: String, code: Int = OsConstants.EIO) = DurableFileError(message, code, "OxProfileFiles")

    fun components(path: String, privateStage: Boolean = false): List<String> {
        val parts = path.split('/')
        if (privateStage && parts.size == 2 && parts[0] in setOf("artifacts", ".files", "staging") && parts[1].startsWith(".stage-") &&
            runCatching { java.util.UUID.fromString(parts[1].removePrefix(".stage-")) }.isSuccess) return parts
        val reserved = (if (privateContent) emptyList() else listOf("payloads", "staging")) +
            listOf("profile.json", "state.sqlite", "state.sqlite-wal", "state.sqlite-shm", "skill-selections.json", "services", "repositories", "mounts", "files", "history", "chats")
        val first = parts.firstOrNull()?.lowercase().orEmpty()
        val valid = path.isNotEmpty() && path.toByteArray().size <= 4096 && parts.size <= 64 && first !in reserved && !first.startsWith("state.sqlite-") &&
            parts.all { part ->
                val lower = part.lowercase()
                part.isNotEmpty() && part != "." && part != ".." && lower !in setOf(".ox", ".files") && !lower.startsWith(".ox-stage-") &&
                    !lower.startsWith(".stage-") && part.toByteArray().size <= 240 && '\\' !in part && part.none { it.code < 32 || it.code == 127 }
            }
        if (!valid) throw failure("Invalid Profile file path", OsConstants.EACCES)
        if (path.lowercase() == "artifacts/.saved.json") throw failure("Private file metadata is not accessible", OsConstants.EACCES)
        if (parts[0] == "conversations" && parts.size > 1) {
            val id = parts[1].toLongOrNull()
            if (id == null || id < 0 || id.toString() != parts[1]) throw failure("Invalid conversation directory", OsConstants.EINVAL)
        }
        return parts
    }

    fun file(path: String, privateStage: Boolean = false): File {
        val parts = components(path, privateStage)
        val base = if (privateStage && parts[0] == "staging") stateRoot else root
        var current = base
        for (part in parts.dropLast(1)) {
            current = File(current, part)
            val info = DurableFiles.stat(current) ?: throw failure("Open Profile file parent", OsConstants.ENOENT)
            if (!OsConstants.S_ISDIR(info.st_mode)) throw failure("Open Profile file parent", OsConstants.ENOTDIR)
        }
        return File(current, parts.last())
    }

    fun openFile(path: String, privateStage: Boolean = false): File {
        val target = file(path, privateStage)
        val info = DurableFiles.stat(target) ?: throw failure("Open Profile file", OsConstants.ENOENT)
        if (!OsConstants.S_ISREG(info.st_mode) || info.st_nlink != 1L) throw failure("Profile file must be an owned regular file", OsConstants.EACCES)
        return target
    }

    fun verify(path: String, size: Int, digest: String, privateStage: Boolean = false) {
        DurablePayloadWriter.verify(openFile(path, privateStage), size, digest)
    }

    private fun existing(target: File, directory: Boolean): Boolean {
        val info = DurableFiles.stat(target) ?: return false
        val matches = if (directory) OsConstants.S_ISDIR(info.st_mode) else OsConstants.S_ISREG(info.st_mode) && info.st_nlink == 1L
        if (!matches) throw failure("Profile file destination is a link or has the wrong type", OsConstants.EACCES)
        return true
    }

    fun entries(directory: File): List<String> {
        val names = directory.list()?.toList() ?: throw failure("Read Profile directory")
        if (names.size > 10_000) throw failure("Directory exceeds entry limit", OsConstants.EINVAL)
        return names
    }

    fun inventory(previous: List<Map<String, Any?>>, prefix: String = ""): Map<String, Any> {
        if (!root.isDirectory) return mapOf("files" to emptyList<Any>(), "directories" to emptyList<Any>())
        val known = previous.mapNotNull { file -> (file["path"] as? String)?.let { it to file } }.toMap()
        val files = mutableListOf<Map<String, Any>>()
        val directories = mutableListOf<String>()
        var count = 0
        var bytes = 0
        var ignored = 0
        val selected = prefix.lowercase()
        fun visit(directory: File, base: String) {
            for (name in entries(directory)) {
                count += 1
                val path = if (base.isEmpty()) name else "$base/$name"
                bytes += path.toByteArray().size
                if (count > 10_000 || bytes > 4 * 1024 * 1024) throw failure("Profile file inventory exceeds limit", OsConstants.EINVAL)
                val candidate = path.lowercase()
                if (selected.isNotEmpty() && candidate != selected && !candidate.startsWith("$selected/") && !selected.startsWith("$candidate/")) continue
                try {
                    components(path)
                } catch (_: DurableFileError) {
                    ignored += 1
                    continue
                }
                val entry = File(directory, name)
                val info = DurableFiles.stat(entry) ?: continue
                when {
                    OsConstants.S_ISDIR(info.st_mode) -> {
                        directories += path
                        visit(entry, path)
                    }
                    OsConstants.S_ISREG(info.st_mode) && info.st_nlink == 1L && info.st_size in 0..DurableFiles.STORED_BYTES -> {
                        val stamp = "${info.st_mtim.tv_sec}:${info.st_mtim.tv_nsec}:${info.st_ctim.tv_sec}:${info.st_ctim.tv_nsec}:${info.st_size}"
                        val mtime = info.st_mtim.tv_sec * 1000.0 + info.st_mtim.tv_nsec / 1_000_000.0
                        val cached = known[path]
                        if (cached != null && cached["stamp"] == stamp && cached["sha256"] is String && cached["binary"] is Boolean) {
                            files += mapOf("path" to path, "size" to info.st_size.toInt(), "sha256" to cached["sha256"]!!, "binary" to cached["binary"]!!, "mtime" to mtime, "stamp" to stamp)
                            continue
                        }
                        val textLimit = if (path == "MEMORY.md") 512 * 1024 else 200 * 1024
                        val hash = MessageDigest.getInstance("SHA-256")
                        val text = java.io.ByteArrayOutputStream()
                        entry.inputStream().use { input ->
                            val buffer = ByteArray(128 * 1024)
                            var remaining = info.st_size
                            while (remaining > 0) {
                                val read = input.read(buffer, 0, minOf(buffer.size.toLong(), remaining).toInt())
                                if (read <= 0) throw failure("Profile file changed during inventory", OsConstants.EBUSY)
                                hash.update(buffer, 0, read)
                                if (info.st_size <= textLimit) text.write(buffer, 0, read)
                                remaining -= read
                            }
                        }
                        val after = Os.lstat(entry.path)
                        if (after.st_size != info.st_size || after.st_mtim.tv_sec != info.st_mtim.tv_sec || after.st_mtim.tv_nsec != info.st_mtim.tv_nsec ||
                            after.st_ctim.tv_sec != info.st_ctim.tv_sec || after.st_ctim.tv_nsec != info.st_ctim.tv_nsec) {
                            throw failure("Profile file changed during inventory", OsConstants.EBUSY)
                        }
                        val content = text.toByteArray()
                        val binary = info.st_size > textLimit || content.contains(0) || !utf8(content)
                        files += mapOf("path" to path, "size" to info.st_size.toInt(), "sha256" to DurablePayloadWriter.hex(hash.digest()), "binary" to binary, "mtime" to mtime, "stamp" to stamp)
                    }
                    else -> ignored += 1
                }
            }
        }
        visit(root, "")
        if (ignored > 0) OxLog.info("profileFiles.inventory", "ignored" to ignored)
        return mapOf("files" to files, "directories" to directories)
    }

    private fun utf8(bytes: ByteArray) = runCatching {
        Charsets.UTF_8.newDecoder().onMalformedInput(java.nio.charset.CodingErrorAction.REPORT).decode(java.nio.ByteBuffer.wrap(bytes))
    }.isSuccess

    private fun validateReplacement(operation: Map<String, Any?>, target: File, path: String) {
        val present = existing(target, false)
        val previous = operation["previous"] as? Map<*, *>
        val size = (previous?.get("size") as? Number)?.toInt()
        val digest = previous?.get("sha256") as? String
        if (size != null && digest != null) {
            if (!present) throw failure("File disappeared before replacement", OsConstants.ENOENT)
            verify(path, size, digest)
        } else if (present) throw failure("Untracked destination already exists", OsConstants.EEXIST)
    }

    fun validate(operations: List<Map<String, Any?>>) {
        if (operations.size > 20_000) throw failure("Profile file mutation exceeds entry limit", OsConstants.EINVAL)
        val created = operations.filter { it["op"] == "mkdir" }.mapNotNull { it["path"] as? String }.toSet()
        val departures = operations.mapNotNull { operation ->
            when (operation["op"]) {
                "remove" -> operation["path"] as? String
                "move" -> operation["source"] as? String
                else -> null
            }
        }.toSet()
        for (operation in operations) {
            val op = operation["op"] as? String
            val path = operation["path"] as? String
            if (op == null || path == null) throw failure("Invalid Profile file mutation", OsConstants.EINVAL)
            val source = operation["source"] as? String
            val size = (operation["size"] as? Number)?.toInt()
            val digest = operation["sha256"] as? String
            if (source != null && size != null && digest != null) verify(source, size, digest, op == "replace")
            val target = try {
                file(path)
            } catch (error: DurableFileError) {
                val parent = path.split('/').dropLast(1).joinToString("/")
                if (error.code == OsConstants.ENOENT && parent in created && op in setOf("mkdir", "replace", "move")) continue
                throw error
            }
            when (op) {
                "mkdir" -> existing(target, true)
                "replace" -> validateReplacement(operation, target, path)
                "move" -> {
                    if (existing(target, false)) throw failure("Destination already exists", OsConstants.EEXIST)
                    if (source == null || size == null || digest == null) throw failure("Invalid move", OsConstants.EINVAL)
                    verify(source, size, digest)
                }
                "trash" -> {
                    val directory = operation["directory"] as? Boolean
                    val recursive = operation["recursive"] as? Boolean
                    if (directory == null || recursive == null || !existing(target, directory)) throw failure("Invalid trash source", OsConstants.ENOENT)
                    if (directory && !recursive && entries(target).isNotEmpty()) throw failure("Directory is not empty", OsConstants.ENOTEMPTY)
                }
                "remove" -> {
                    val directory = operation["directory"] == true
                    if (!existing(target, directory)) throw failure("Entry disappeared before deletion", OsConstants.ENOENT)
                    if (directory && !entries(target).all { "$path/$it" in departures }) throw failure("Directory contains untracked files", OsConstants.ENOTEMPTY)
                }
                else -> throw failure("Unknown Profile file mutation", OsConstants.EINVAL)
            }
        }
    }

    fun apply(operations: List<Map<String, Any?>>, preparingLegacy: Boolean = false, trash: (File) -> Unit) {
        if (operations.size > 20_000) throw failure("Profile file mutation exceeds entry limit", OsConstants.EINVAL)
        for (operation in operations) {
            val op = operation["op"] as? String
            val path = operation["path"] as? String
            if (op == null || path == null) throw failure("Invalid Profile file mutation", OsConstants.EINVAL)
            val target = try {
                file(path)
            } catch (error: DurableFileError) {
                if (op in setOf("remove", "trash") && error.code == OsConstants.ENOENT) continue
                throw error
            }
            when (op) {
                "mkdir" -> if (!existing(target, true)) {
                    try {
                        Os.mkdir(target.path, "700".toInt(8))
                    } catch (error: ErrnoException) {
                        throw failure("Create Profile directory: ${error.message}", error.errno)
                    }
                }
                "trash" -> {
                    val directory = operation["directory"] as? Boolean ?: throw failure("Invalid trash operation", OsConstants.EINVAL)
                    if (existing(target, directory)) {
                        validate(listOf(operation))
                        trash(target)
                        OxLog.info("profileFiles.trash", "directory" to directory)
                    }
                }
                "remove" -> {
                    val directory = operation["directory"] as? Boolean ?: throw failure("Invalid removal", OsConstants.EINVAL)
                    if (existing(target, directory)) {
                        try {
                            Os.remove(target.path)
                        } catch (error: ErrnoException) {
                            throw failure("Remove Profile file entry: ${error.message}", error.errno)
                        }
                    }
                }
                "replace", "move" -> {
                    val source = operation["source"] as? String
                    val size = (operation["size"] as? Number)?.toInt()
                    val digest = operation["sha256"] as? String
                    val staged = source != null && (source.startsWith("staging/.stage-") || source.startsWith(".files/.stage-") || source.startsWith("artifacts/.stage-"))
                    if (source == null || size == null || digest == null || size < 0 || size.toLong() > DurableFiles.STORED_BYTES || digest.length != 64 ||
                        !digest.all { it in "0123456789abcdef" } || (op == "replace" && !staged)) throw failure("Invalid file mutation", OsConstants.EINVAL)
                    val sourceFile = try {
                        file(source, op == "replace")
                    } catch (error: DurableFileError) {
                        if (error.code == OsConstants.ENOENT) {
                            verify(path, size, digest)
                            continue
                        }
                        throw error
                    }
                    if (!existing(sourceFile, false)) {
                        verify(path, size, digest)
                        continue
                    }
                    verify(source, size, digest, op == "replace")
                    val destinationExists = existing(target, false)
                    if (op == "move" && destinationExists) throw failure("Move destination already exists", OsConstants.EEXIST)
                    if (op == "replace" && !(preparingLegacy && operation["previous"] == null && source.startsWith("artifacts/.stage-"))) validateReplacement(operation, target, path)
                    try {
                        if (op == "move") {
                            DurableFiles.renameExclusive(sourceFile, target)
                        } else {
                            Os.rename(sourceFile.path, target.path)
                        }
                    } catch (error: ErrnoException) {
                        throw failure("Publish Profile file: ${error.message}", error.errno)
                    }
                    DurableFiles.syncDirectory(sourceFile.parentFile!!)
                }
                else -> throw failure("Unknown Profile file mutation", OsConstants.EINVAL)
            }
            DurableFiles.syncDirectory(target.parentFile!!)
        }
        OxLog.info("profileFiles.apply", "operations" to operations.size)
    }
}

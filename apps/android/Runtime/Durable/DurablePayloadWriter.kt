package ai.openox.ox.runtime.durable

import android.system.Os
import android.system.OsConstants
import java.io.File
import java.io.FileDescriptor
import java.io.RandomAccessFile
import java.security.MessageDigest
import java.util.UUID
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

class DurablePayloadWriter(private val directory: File) {
    private val stage = File(directory, ".payload-${UUID.randomUUID().toString().uppercase()}")
    private val file = RandomAccessFile(stage, "rw")
    private val hash = MessageDigest.getInstance("SHA-256")
    private var published = false
    var size = 0
        private set

    fun append(data: ByteArray) {
        if (published) throw DurableFileError("Published payloads are immutable")
        file.seek(size.toLong())
        file.write(data)
        hash.update(data)
        size += data.size
    }

    fun read(offset: Int, length: Int): ByteArray {
        if (published) throw DurableFileError("Payload capture is closed")
        if (offset < 0 || length < 0 || length > 64 * 1024 || offset > size || length > size - offset) throw DurableFileError("Invalid bounded payload capture")
        return ByteArray(length).also {
            file.seek(offset.toLong())
            file.readFully(it)
        }
    }

    fun finish(): JsonObject {
        if (published) throw DurableFileError("Payload is already published")
        val digest = hex(hash.digest())
        val name = "payload-$digest.json"
        file.fd.sync()
        file.close()
        val target = File(directory, name)
        try {
            DurableFiles.renameExclusive(stage, target)
        } catch (error: android.system.ErrnoException) {
            if (error.errno != OsConstants.EEXIST) throw DurableFileError("Publish payload: ${error.message}")
            verify(target, size, digest)
            if (!stage.delete()) throw DurableFileError("Synchronize payload publication")
        }
        published = true
        DurableFiles.syncDirectory(directory)
        return buildJsonObject {
            put("path", "artifacts/$name")
            put("size", size)
            put("sha256", digest)
        }
    }

    fun discard() {
        runCatching { file.close() }
        stage.delete()
    }

    companion object {
        fun verify(file: File, size: Int, digest: String) {
            val before = DurableFiles.regular(file) ?: throw DurableFileError("Payload must match an immutable regular file")
            if (before.st_size != size.toLong()) throw DurableFileError("Payload must match an immutable regular file")
            val actual = file.inputStream().use { input -> DurableFiles.sha256(input, size.toLong()) }
            if (actual != digest) throw DurableFileError("Payload digest mismatch")
            val after = Os.lstat(file.path)
            if (after.st_size != before.st_size || after.st_mtime != before.st_mtime) throw DurableFileError("Payload changed during verification")
        }

        fun verify(descriptor: FileDescriptor, size: Int, digest: String) {
            val info = Os.fstat(descriptor)
            if (!OsConstants.S_ISREG(info.st_mode) || info.st_nlink != 1L || info.st_size != size.toLong()) throw DurableFileError("Payload must match an immutable regular file")
            val actual = java.io.FileInputStream(descriptor).let { input -> DurableFiles.sha256(input, size.toLong()) }
            if (actual != digest) throw DurableFileError("Payload digest mismatch")
        }

        fun hex(bytes: ByteArray) = bytes.joinToString("") { "%02x".format(it) }
    }
}

class DurableFileError(message: String, val code: Int = 1, val domain: String = "OxDurableFiles") : Exception(message)

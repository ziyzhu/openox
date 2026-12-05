package ai.openox.ox.runtime.durable

import ai.openox.ox.diagnostics.OxLog
import android.system.ErrnoException
import android.system.Os
import android.system.OsConstants
import java.io.File
import java.io.RandomAccessFile
import java.security.MessageDigest
import java.util.Base64
import java.util.UUID
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.doubleOrNull
import kotlinx.serialization.json.longOrNull

class DurableFileStore(private val root: File, private val stateRoot: File, private val trash: File) {
    private class Handle(val file: RandomAccessFile, val name: String, val stage: File?, val size: Int, val directory: File?, val namespace: String) {
        var offset = 0
        val hash: MessageDigest = MessageDigest.getInstance("SHA-256")
    }

    private val publicFiles = DurableFileDirectory(root, stateRoot)
    private val privateFiles = DurableFileDirectory(stateRoot, privateContent = true)
    private val staging = File(stateRoot, "staging")
    private val payloads = File(stateRoot, "payloads")
    private val legacy = File(root, "artifacts")
    private val handles = mutableMapOf<String, Handle>()
    private var closed = false
    private var acquired = false

    @Synchronized
    fun perform(params: JsonObject): JsonElement {
        val op = params.string("op") ?: throw failure("Invalid file operation")
        if (op == "close") {
            close()
            return JsonNull
        }
        acquire()
        return when (op) {
            "conversationDecode" -> throw failure("Predecessor conversation import is not available on this device yet")
            "filesInventory" -> toJson(publicFiles.inventory(list(params["files"]), params.string("prefix").orEmpty()))
            "filesVerify" -> {
                val path = params.string("path")
                val size = params.int("size")
                val digest = params.string("sha256")
                if (path == null || size == null || size < 0 || digest == null) throw failure("Invalid file verification")
                val source = payloadPath(path)
                (if (source == null) publicFiles else privateFiles).verify(source ?: path, size, digest)
                JsonNull
            }
            "filesSweep" -> {
                if (handles.isNotEmpty()) throw failure("Cannot sweep active file transfers")
                var removed = 0
                for (directory in listOf(staging, legacy).filter { it.isDirectory }) {
                    directory.listFiles().orEmpty().filter { it.name.startsWith(".stage-") || it.name.startsWith(".write-") }.forEach {
                        if (!it.delete()) throw failure("Remove orphaned staging")
                        removed += 1
                    }
                    DurableFiles.syncDirectory(directory)
                }
                if (removed > 0) OxLog.info("filesystem.staging.reclaimed", "files" to removed)
                JsonNull
            }
            "inventory" -> JsonArray(if (legacy.isDirectory) legacy.list().orEmpty().filter { !it.startsWith(".") }.map { JsonPrimitive("artifacts/$it") } else emptyList())
            "filesApply", "filesValidate", "filesPreparePending" -> {
                val operations = list(params["operations"]).takeIf { params["operations"] is JsonArray } ?: throw failure("Invalid file operations")
                try {
                    val publicOperations = operations.filter { payloadPath(it["path"] as? String ?: "") == null }
                    val privateOperations = operations.filter { payloadPath(it["path"] as? String ?: "") != null }.map { it + ("path" to payloadPath(it["path"] as String)) }
                    for ((store, mutations) in listOf(publicFiles to publicOperations, privateFiles to privateOperations)) {
                        if (mutations.isEmpty()) continue
                        if (op == "filesValidate") store.validate(mutations) else store.apply(mutations, op == "filesPreparePending", ::moveToTrash)
                    }
                } catch (error: DurableFileError) {
                    val conflict = error.domain == "OxDurablePayload" ||
                        (error.domain == "OxProfileFiles" && error.code in setOf(OsConstants.ENOENT, OsConstants.EEXIST, OsConstants.ENOTEMPTY, OsConstants.EACCES, OsConstants.ELOOP))
                    if (op == "filesApply" && (operations.all { it["op"] == "trash" } || conflict)) {
                        OxLog.warning("filesystem.recovery.conflict", "operations" to operations.size, "domain" to error.domain, "code" to error.code)
                        return JsonObject(mapOf("conflict" to JsonPrimitive(true)))
                    }
                    throw error
                }
                if (op == "filesPreparePending") OxLog.info("filesystem.recovery.predecessor", "operations" to operations.size)
                JsonNull
            }
            "filesOpen" -> {
                val path = params.string("path")
                val size = params.int("size")
                if (handles.size >= 4 || path == null || size == null || size < 0) throw failure("Invalid file read")
                val source = payloadPath(path)
                val file = (if (source == null) publicFiles else privateFiles).openFile(source ?: path)
                if (file.length() != size.toLong()) throw failure("File size mismatch")
                val token = UUID.randomUUID().toString().uppercase()
                handles[token] = Handle(RandomAccessFile(file, "r"), path, null, size, null, "")
                JsonPrimitive(token)
            }
            "filesDuplicate" -> {
                val path = params.string("path")
                val size = params.int("size")
                val digest = params.string("sha256")
                if (path == null || size == null || size < 0 || digest == null) throw failure("Invalid file duplicate")
                val source = publicFiles.openFile(path)
                val name = ".stage-${UUID.randomUUID().toString().uppercase()}"
                val copy = File(staging, name)
                try {
                    source.inputStream().use { input -> copy.outputStream().use { output -> input.copyTo(output); output.fd.sync() } }
                    DurablePayloadWriter.verify(copy, size, digest)
                    DurableFiles.syncDirectory(staging)
                } catch (error: Exception) {
                    copy.delete()
                    throw error
                }
                OxLog.info("filesystem.duplicate", "bytes" to size)
                JsonObject(mapOf("path" to JsonPrimitive("staging/$name"), "size" to JsonPrimitive(size), "sha256" to JsonPrimitive(digest)))
            }
            "filesReadRange", "payloadVerify" -> {
                val path = params.string("path")
                val size = params.int("size")
                val digest = params.string("sha256")
                if (path == null || size == null || size < 0 || digest == null) throw failure("Invalid file range")
                if (op != "filesReadRange" && path != "artifacts/payload-$digest.json") throw failure("Invalid predecessor payload")
                val source = payloadPath(path)
                val file = (if (source == null) publicFiles else privateFiles).openFile(source ?: path)
                DurablePayloadWriter.verify(file, size, digest)
                if (op == "payloadVerify") return JsonNull
                val offset = params.int("offset")
                val length = params.int("length")
                if (offset == null || length == null || length > 32 * 1024 * 1024) throw failure("File range exceeds the read limit")
                JsonPrimitive(Base64.getEncoder().encodeToString(range(file, size, offset, length)))
            }
            "release" -> {
                params.string("token")?.let(::release)
                JsonNull
            }
            "begin", "filesStage", "open", "flush" -> {
                val private = op == "filesStage"
                if (!private) legacy.mkdirs()
                val directory = if (private) staging else legacy
                val name = if (private) ".stage-${UUID.randomUUID().toString().uppercase()}" else basename(params.string("path"))
                if (op == "flush") {
                    RandomAccessFile(File(directory, name), "r").use { it.fd.sync() }
                    DurableFiles.syncDirectory(directory)
                    return JsonNull
                }
                val size = params.int("size")
                if (handles.size >= 4 || size == null || size < 0) throw failure("File size or transfer limit exceeded")
                val token = UUID.randomUUID().toString().uppercase()
                if (op == "begin" || private) {
                    val stage = File(directory, ".write-$token")
                    if (!stage.createNewFile()) throw failure("Stage file")
                    handles[token] = Handle(RandomAccessFile(stage, "rw"), name, stage, size, directory, if (private) "staging" else "artifacts")
                } else {
                    val file = File(directory, name)
                    if (DurableFiles.regular(file)?.st_size != size.toLong()) throw failure("File size mismatch")
                    handles[token] = Handle(RandomAccessFile(file, "r"), name, null, size, null, "")
                }
                JsonPrimitive(token)
            }
            else -> transfer(op, params)
        }
    }

    private fun transfer(op: String, params: JsonObject): JsonElement {
        val token = params.string("token")
        val handle = token?.let(handles::get) ?: throw failure("File transfer expired")
        if (op == "write" || op == "read") {
            val offset = params.int("offset")
            if (offset != handle.offset) throw failure("Invalid file offset")
            if (op == "write") {
                val bytes = (params["bytes"] as? JsonArray)?.map { (it as JsonPrimitive).content.toInt().toByte() }?.toByteArray()
                if (handle.stage == null || bytes == null || bytes.isEmpty() || bytes.size > CHUNK || offset + bytes.size > handle.size) throw failure("Invalid file write")
                handle.file.seek(offset.toLong())
                handle.file.write(bytes)
                handle.hash.update(bytes)
                handle.offset += bytes.size
                return JsonNull
            }
            val length = params.int("length")
            if (handle.stage != null || length == null || length !in 1..CHUNK || offset + length > handle.size) throw failure("Invalid file read")
            val data = ByteArray(length)
            handle.file.seek(offset.toLong())
            handle.file.readFully(data)
            handle.hash.update(data)
            handle.offset += length
            return JsonArray(data.map { JsonPrimitive(it.toInt() and 0xFF) })
        }
        if (handle.offset != handle.size) throw failure("File transfer is incomplete")
        val digest = DurablePayloadWriter.hex(handle.hash.digest())
        if (op == "verify") {
            if (handle.stage != null || params.string("sha256") != digest) throw failure("File digest does not match committed metadata")
            return JsonNull
        }
        val stage = handle.stage
        val directory = handle.directory
        if (op == "publish" && stage != null && directory != null) {
            handle.file.fd.sync()
            val target = File(directory, handle.name)
            try {
                DurableFiles.renameExclusive(stage, target)
            } catch (error: ErrnoException) {
                throw DurableFileError("Stage destination already exists: ${error.message}", error.errno)
            }
            DurableFiles.syncDirectory(directory)
            return JsonObject(mapOf("path" to JsonPrimitive("${handle.namespace}/${handle.name}"), "size" to JsonPrimitive(handle.size), "sha256" to JsonPrimitive(digest)))
        }
        throw failure("Unknown file operation")
    }

    fun payloadWriter(): DurablePayloadWriter {
        acquire()
        payloads.mkdirs()
        return DurablePayloadWriter(payloads)
    }

    @Synchronized
    fun acquire() {
        if (closed) throw failure("File owner closed; reacquire after reopening")
        if (acquired) return
        root.mkdirs()
        stateRoot.mkdirs()
        staging.mkdirs()
        acquired = true
    }

    @Synchronized
    fun close() {
        if (closed) return
        handles.keys.toList().forEach(::release)
        closed = true
    }

    private fun moveToTrash(target: File) {
        val destination = File(trash, "${System.currentTimeMillis()}-${UUID.randomUUID().toString().take(8)}-${target.name}")
        trash.mkdirs()
        try {
            Os.rename(target.path, destination.path)
        } catch (error: ErrnoException) {
            throw DurableFileError("Move to trash: ${error.message}", error.errno, "OxProfileFiles")
        }
    }

    private fun payloadPath(path: String): String? {
        if (path.startsWith("payloads/")) return path
        val digest = path.removePrefix("artifacts/payload-").removeSuffix(".json")
        if (!path.startsWith("artifacts/payload-") || !path.endsWith(".json") || digest.length != 64 || !digest.all { it in "0123456789abcdef" }) return null
        return "payloads/" + path.removePrefix("artifacts/")
    }

    private fun range(file: File, size: Int, offset: Int, length: Int): ByteArray {
        if (offset < 0 || length < 0 || offset > size || length > size - offset) throw failure("File range is outside its contents")
        return RandomAccessFile(file, "r").use { input ->
            ByteArray(length).also {
                input.seek(offset.toLong())
                input.readFully(it)
            }
        }
    }

    private fun basename(path: String?): String {
        if (path == null || !path.startsWith("artifacts/")) throw failure("Expected a predecessor file path")
        val name = path.removePrefix("artifacts/")
        if (name.isEmpty() || name.startsWith(".") || name.toByteArray().size > 240 || '/' in name || '\\' in name || name.any { it.code < 32 || it.code == 127 }) {
            throw failure("Invalid predecessor filename")
        }
        return name
    }

    private fun release(token: String) {
        val handle = handles.remove(token) ?: return
        runCatching { handle.file.close() }
        handle.stage?.let { if (it.exists() && !it.delete()) OxLog.warning("filesystem.staging.cleanupFailed") }
    }

    private fun failure(message: String) = DurableFileError(message)

    private fun JsonObject.string(key: String) = (this[key] as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull

    private fun JsonObject.int(key: String) = (this[key] as? JsonPrimitive)?.longOrNull?.takeIf { it in Int.MIN_VALUE..Int.MAX_VALUE }?.toInt()

    private fun list(value: JsonElement?): List<Map<String, Any?>> = (value as? JsonArray).orEmpty().mapNotNull { (it as? JsonObject)?.let(::plain) }

    private fun plain(value: JsonObject): Map<String, Any?> = value.mapValues { (_, element) -> plain(element) }

    private fun plain(element: JsonElement): Any? = when (element) {
        JsonNull -> null
        is JsonPrimitive -> if (element.isString) element.content else element.booleanOrNull ?: element.longOrNull ?: element.doubleOrNull
        is JsonObject -> plain(element)
        is JsonArray -> element.map(::plain)
    }

    private fun toJson(value: Any?): JsonElement = when (value) {
        null -> JsonNull
        is JsonElement -> value
        is String -> JsonPrimitive(value)
        is Number -> JsonPrimitive(value)
        is Boolean -> JsonPrimitive(value)
        is Map<*, *> -> JsonObject(value.entries.associate { (key, item) -> key.toString() to toJson(item) })
        is List<*> -> JsonArray(value.map(::toJson))
        else -> JsonPrimitive(value.toString())
    }

    private companion object {
        const val CHUNK = 128 * 1024
    }
}

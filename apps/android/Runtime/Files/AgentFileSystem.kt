package ai.openox.ox.runtime.files

import androidx.core.net.toUri
import ai.openox.ox.runtime.durable.AgentRuntimeException
import ai.openox.ox.runtime.services.native.DeviceFolderStore
import ai.openox.ox.runtime.services.string
import java.io.File
import java.nio.ByteBuffer
import java.nio.charset.CharacterCodingException
import java.nio.charset.CodingErrorAction
import java.nio.file.Files
import java.nio.file.StandardCopyOption
import java.util.Base64
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.addJsonObject
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonObject

class ProfileFiles(
    private val files: File,
    private val temporary: File,
    private val bundle: File,
    private val local: File,
    private val skills: File,
    private val folders: DeviceFolderStore,
    private val profileId: String,
) {
    private class Capability(val conversation: Int, val operation: String)

    private class Refusal(val code: String, message: String) : Exception(message)

    private class Location(val file: File, val writable: Boolean)

    private val capabilities = ConcurrentHashMap<String, Capability>()

    val mounts: JsonArray = buildJsonArray {
        addJsonObject {
            put("path", FILES)
            put("access", "readWrite")
        }
        addJsonObject {
            put("path", TEMPORARY)
            put("access", "readOnly")
        }
        addJsonObject {
            put("path", SKILLS)
            put("access", "readWrite")
        }
        addJsonObject {
            put("path", REPOSITORIES)
            put("access", "readWrite")
        }
        addJsonObject {
            put("path", MOUNTS)
            put("access", "readWrite")
        }
    }

    init {
        files.mkdirs()
        skills.mkdirs()
        temporary.deleteRecursively()
        local.mkdirs()
        File(local, "repository.json").takeUnless { it.exists() }?.writeText("{\n  \"version\": 3,\n  \"name\": \"Local\",\n  \"services\": [],\n  \"skills\": []\n}\n")
    }

    fun rooted(path: JsonElement): JsonElement {
        val text = (path as? JsonPrimitive)?.takeIf { it.isString }?.content?.trimStart('/')?.removePrefix("./") ?: return path
        return JsonPrimitive(if (text.isEmpty() || text.substringBefore('/') in ROOTS) text else "$FILES/$text")
    }

    fun grant(conversation: Int, operation: String): String =
        UUID.randomUUID().toString().also { capabilities[it] = Capability(conversation, operation) }

    fun revoke(token: String) {
        capabilities.remove(token)
    }

    fun forget(conversation: Int) {
        scratch(conversation).deleteRecursively()
    }

    suspend fun attach(conversation: Int, name: String, bytes: ByteArray): String = withContext(Dispatchers.IO) {
        if (bytes.size > MAX_FILE_BYTES) throw IllegalArgumentException("Attachments must be 32 MiB or smaller")
        val clean = name.substringAfterLast('/').replace(Regex("[\\u0000-\\u001f:*?\"<>|\\\\]"), "_").trim().trimStart('.').ifEmpty { "Attachment" }.take(MAX_NAME)
        val folder = File(files, "$ATTACHMENTS/$conversation").apply { mkdirs() }
        val stem = clean.substringBeforeLast('.', clean)
        val extension = clean.substringAfterLast('.', "").let { if (it.isEmpty() || it == clean) "" else ".$it" }
        val target = generateSequence(1) { it + 1 }.map { index -> File(folder, if (index == 1) clean else "$stem $index$extension") }.first { !it.exists() }
        target.writeBytes(bytes)
        "$FILES/$ATTACHMENTS/$conversation/${target.name}"
    }

    fun file(path: String): File? {
        val parts = path.trimStart('/').split('/')
        if (parts.firstOrNull() != FILES || parts.any { it.isEmpty() || it == "." || it == ".." }) return null
        val target = parts.drop(1).fold(files) { parent, name -> File(parent, name) }
        return target.takeIf { it.isFile && it.canonicalPath.startsWith(files.canonicalPath + File.separator) }
    }

    suspend fun keep(conversation: Int, output: String): String = withContext(Dispatchers.IO) {
        val name = "output-${UUID.randomUUID().toString().take(8)}.txt"
        scratch(conversation).apply { mkdirs() }.resolve(name).writeText(output)
        "$TEMPORARY/$name"
    }

    suspend fun perform(params: JsonObject): JsonElement = withContext(Dispatchers.IO) {
        val capability = params.string("capability")?.let(capabilities::get) ?: throw AgentRuntimeException("Filesystem backend capability is expired or outside its scope")
        val operation = params.string("op") ?: throw AgentRuntimeException("Missing filesystem operation")
        val path = params.string("path") ?: throw AgentRuntimeException("Missing filesystem path")
        try {
            buildJsonObject { put("value", perform(capability, operation, path, params)) }
        } catch (refusal: Refusal) {
            buildJsonObject {
                putJsonObject("error") {
                    put("code", refusal.code)
                    put("message", refusal.message)
                }
            }
        }
    }

    private fun perform(capability: Capability, operation: String, path: String, params: JsonObject): JsonElement {
        if (path == MOUNTS || path.startsWith("$MOUNTS/")) return mounted(capability, operation, path, params)
        if (path == REPOSITORIES) return when (operation) {
            "info" -> item(path, local.parentFile ?: local)
            "list" -> buildJsonArray {
                add(item("$REPOSITORIES/$BUILTIN", bundle))
                add(item("$REPOSITORIES/$LOCAL", local))
            }
            else -> throw Refusal("permission_denied", "This location is read-only")
        }
        val location = locate(capability, path)
        val target = location.file
        if (operation in MUTATIONS) {
            if (!location.writable) throw Refusal("permission_denied", "This location is read-only")
            val allowed = if (operation == "write") capability.operation in WRITERS else capability.operation == operation
            if (!allowed) throw AgentRuntimeException("Filesystem capability cannot $operation")
        }
        return when (operation) {
            "info" -> if (target.exists()) item(path, target) else throw Refusal("not_found", "File not found")
            "list" -> {
                if (!target.exists()) throw Refusal("not_found", "Directory not found")
                val children = (target.listFiles() ?: throw Refusal("not_directory", "Not a directory")) +
                    if (path == SKILLS) File(bundle, SKILLS).listFiles().orEmpty().filter { system -> target.listFiles().orEmpty().none { it.name == system.name } } else emptyList()
                if (children.size > MAX_ENTRIES) throw Refusal("invalid", "Directory exceeds entry limit")
                buildJsonArray { children.sortedBy { it.name }.forEach { add(item("$path/${it.name}", it)) } }
            }
            "read" -> read(target)
            "write" -> {
                if (target.isDirectory) throw Refusal("is_directory", "Path is a directory")
                val bytes = params.string("base64")?.let { encoded ->
                    runCatching { Base64.getDecoder().decode(encoded) }.getOrElse { throw Refusal("invalid", "Invalid Base64 content") }
                } ?: run {
                    val content = params.string("content") ?: throw AgentRuntimeException("Missing file content")
                    val expected = params.string("expected")
                    if (expected != null && target.isFile && target.readText() != expected) throw Refusal("invalid", "File changed since it was read; read it again before editing")
                    content.toByteArray()
                }
                if (bytes.size > MAX_FILE_BYTES) throw Refusal("invalid", "File exceeds the 32 MiB limit")
                target.parentFile?.mkdirs()
                val staged = File(target.parentFile, ".${target.name}.${UUID.randomUUID()}.tmp")
                try {
                    staged.writeBytes(bytes)
                    Files.move(staged.toPath(), target.toPath(), StandardCopyOption.REPLACE_EXISTING, StandardCopyOption.ATOMIC_MOVE)
                } finally {
                    staged.delete()
                }
                JsonNull
            }
            "mkdir" -> {
                if (target.isFile) throw Refusal("invalid", "A file already exists at this path")
                val recursive = (params["recursive"] as? JsonPrimitive)?.booleanOrNull == true
                if (!recursive && target.parentFile?.isDirectory != true) throw Refusal("not_found", "Parent directory not found")
                if (!target.isDirectory && !target.mkdirs()) throw Refusal("unknown", "Could not create the directory")
                JsonNull
            }
            "move", "copy" -> {
                val to = params.string("to") ?: throw AgentRuntimeException("Missing transfer destination")
                val arrival = locate(capability, to)
                if (!arrival.writable) throw Refusal("permission_denied", "This location is read-only")
                val destination = arrival.file
                if (!target.exists()) throw Refusal("not_found", "File not found")
                if (destination.exists()) throw Refusal("invalid", "Destination already exists")
                if (destination.canonicalPath.startsWith(target.canonicalPath + File.separator)) throw Refusal("invalid", "Destination is inside the source")
                destination.parentFile?.mkdirs()
                if (operation == "move") Files.move(target.toPath(), destination.toPath()) else target.copyRecursively(destination)
                JsonNull
            }
            "rm" -> throw Refusal("permission_denied", "Deleting files is not available on this device yet")
            "activate" -> JsonNull
            else -> throw AgentRuntimeException("Unsupported filesystem operation $operation")
        }
    }

    private fun mounted(capability: Capability, operation: String, path: String, params: JsonObject): JsonElement {
        val parts = path.split('/')
        if (parts.any { it.isEmpty() || it == "." || it == ".." }) throw Refusal("invalid", "Invalid path")
        if (parts.size == 1) return when (operation) {
            "info" -> buildJsonObject {
                put("path", MOUNTS)
                put("name", MOUNTS)
                put("kind", "directory")
                put("size", 0)
                put("mtimeMs", 0)
            }
            "list" -> buildJsonArray {
                folders.grants(profileId).forEach { grant ->
                    addJsonObject {
                        put("path", "$MOUNTS/${grant.id}")
                        put("name", grant.id)
                        put("kind", "directory")
                        put("size", 0)
                        put("mtimeMs", 0)
                    }
                }
            }
            else -> throw Refusal("permission_denied", "Choose folders in Settings › Profile › Files")
        }
        val grant = runCatching { folders.requireGrant(parts[1], profileId) }.getOrElse { throw Refusal("not_found", it.message ?: "Folder is not granted") }
        val tree = grant.uri.toUri()
        val components = parts.drop(2)
        if (operation in MUTATIONS) {
            val allowed = if (operation == "write") capability.operation in WRITERS else capability.operation == operation
            if (!allowed) throw AgentRuntimeException("Filesystem capability cannot $operation")
        }
        fun entryItem(entryPath: String, entry: DeviceFolderStore.Entry) = buildJsonObject {
            put("path", entryPath)
            put("name", entryPath.substringAfterLast('/'))
            put("kind", if (entry.directory) "directory" else "file")
            put("size", if (entry.directory) 0 else entry.size)
            put("mtimeMs", entry.modified)
        }
        return try {
            when (operation) {
                "info" -> {
                    val document = folders.resolve(grant, components) ?: throw Refusal("not_found", "File not found")
                    entryItem(path, folders.entry(tree, document) ?: throw Refusal("not_found", "File not found"))
                }
                "list" -> {
                    val document = folders.resolve(grant, components) ?: throw Refusal("not_found", "Directory not found")
                    val children = folders.children(tree, document)
                    if (children.size > MAX_ENTRIES) throw Refusal("invalid", "Directory exceeds entry limit")
                    buildJsonArray { children.sortedBy { it.name }.forEach { add(entryItem("$path/${it.name}", it)) } }
                }
                "read" -> {
                    val document = folders.resolve(grant, components) ?: throw Refusal("not_found", "File not found")
                    val entry = folders.entry(tree, document) ?: throw Refusal("not_found", "File not found")
                    if (entry.directory) throw Refusal("is_directory", "Path is a directory")
                    if (entry.size > MAX_FILE_BYTES) throw Refusal("invalid", "File exceeds the 32 MiB limit")
                    decoded(folders.read(tree, document))
                }
                "write" -> {
                    if (components.isEmpty()) throw Refusal("is_directory", "Path is a directory")
                    val parent = folders.resolve(grant, components.dropLast(1)) ?: throw Refusal("not_found", "Parent directory not found")
                    val existing = folders.resolve(grant, components)
                    val bytes = params.string("base64")?.let { Base64.getDecoder().decode(it) }
                        ?: (params.string("content") ?: throw AgentRuntimeException("Missing file content")).also { content ->
                            val expected = params.string("expected")
                            if (expected != null && existing != null && String(folders.read(tree, existing)) != expected) {
                                throw Refusal("invalid", "File changed since it was read; read it again before editing")
                            }
                        }.toByteArray()
                    if (bytes.size > MAX_FILE_BYTES) throw Refusal("invalid", "File exceeds the 32 MiB limit")
                    folders.write(tree, parent, components.last(), existing, bytes)
                    JsonNull
                }
                "mkdir" -> {
                    if (components.isEmpty()) return JsonNull
                    if (folders.resolve(grant, components) != null) return JsonNull
                    val recursive = (params["recursive"] as? JsonPrimitive)?.booleanOrNull == true
                    var parent = folders.resolve(grant, emptyList())!!
                    components.forEachIndexed { index, name ->
                        val next = folders.resolve(grant, components.take(index + 1))
                        parent = next ?: if (recursive || index == components.lastIndex) folders.mkdir(tree, parent, name) else throw Refusal("not_found", "Parent directory not found")
                    }
                    JsonNull
                }
                "activate" -> JsonNull
                else -> throw Refusal("permission_denied", "This operation is not available in granted folders on this device yet")
            }
        } catch (error: SecurityException) {
            throw Refusal("permission_denied", "Folder access was revoked; choose the folder again in Settings")
        }
    }

    private fun read(target: File): JsonElement {
        if (!target.exists()) throw Refusal("not_found", "File not found")
        if (target.isDirectory) throw Refusal("is_directory", "Path is a directory")
        if (target.length() > MAX_FILE_BYTES) return buildJsonObject {
            put("text", null)
            put("unsupported", null)
            put("truncated", true)
        }
        return decoded(target.readBytes())
    }

    private fun decoded(bytes: ByteArray): JsonElement {
        val text = try {
            Charsets.UTF_8.newDecoder().onMalformedInput(CodingErrorAction.REPORT).onUnmappableCharacter(CodingErrorAction.REPORT)
                .decode(ByteBuffer.wrap(bytes)).toString()
        } catch (_: CharacterCodingException) {
            null
        }
        return buildJsonObject {
            put("text", text)
            put("unsupported", if (text == null) "This file is not UTF-8 text and cannot be read on this device yet." else null)
            put("truncated", false)
        }
    }

    private fun item(path: String, file: File) = buildJsonObject {
        put("path", path)
        put("name", path.substringAfterLast('/'))
        put("kind", if (file.isDirectory) "directory" else "file")
        put("size", if (file.isDirectory) 0 else file.length())
        put("mtimeMs", file.lastModified())
    }

    private fun locate(capability: Capability, path: String): Location {
        val parts = path.split('/')
        if (parts.any { it.isEmpty() || it == "." || it == ".." }) throw Refusal("invalid", "Invalid path")
        val repository = parts.getOrNull(1)
        val (root, depth, writable) = when {
            parts.first() == FILES -> Triple(files, 1, parts.size > 1)
            parts.first() == TEMPORARY -> Triple(scratch(capability.conversation), 1, false)
            parts.first() == SKILLS && parts.size > 1 && File(bundle, "$SKILLS/${parts[1]}").isDirectory -> Triple(File(bundle, SKILLS), 1, false)
            parts.first() == SKILLS -> Triple(skills, 1, parts.size > 2)
            parts.first() == REPOSITORIES && repository == BUILTIN -> Triple(bundle, 2, false)
            parts.first() == REPOSITORIES && repository == LOCAL -> Triple(local, 2, parts.size > 2)
            else -> throw Refusal("not_found", "No mount owns this path")
        }
        val target = parts.drop(depth).fold(root) { parent, name -> File(parent, name) }
        val base = root.canonicalPath
        val resolved = target.canonicalPath
        if (resolved != base && !resolved.startsWith(base + File.separator)) throw Refusal("permission_denied", "Path leaves its mount")
        return Location(target, writable)
    }

    private fun scratch(conversation: Int) = File(temporary, conversation.toString())

    private fun JsonObject.string(key: String): String? = (this[key] as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull

    companion object {
        private const val FILES = "files"
        private const val MOUNTS = "mounts"
        private const val ATTACHMENTS = "attachments"
        private const val MAX_NAME = 240
        private const val TEMPORARY = "tmp"
        private const val SKILLS = "skills"
        const val REPOSITORIES = "repositories"
        const val BUILTIN = "builtin"
        const val LOCAL = "local"
        private const val MAX_ENTRIES = 10_000
        private val ROOTS = setOf(FILES, TEMPORARY, SKILLS, REPOSITORIES, MOUNTS)
        private const val MAX_FILE_BYTES = 32 * 1024 * 1024
        private val MUTATIONS = setOf("write", "mkdir", "move", "copy", "rm")
        private val WRITERS = setOf("write", "edit")
    }
}

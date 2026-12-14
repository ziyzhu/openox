package ai.openox.ox.runtime.files

import ai.openox.ox.diagnostics.OxLog
import ai.openox.ox.runtime.durable.AgentRuntimeException
import ai.openox.ox.runtime.durable.AgentRuntime
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

class ReadOnlyFiles(snapshot: Snapshot, val scope: String, reservedPaths: List<String>) {
    @Serializable
    data class Snapshot(val scope: String, val mounts: List<Mount>) {
        @Serializable
        data class Mount(val path: String, val access: String, val files: Map<String, String>)
    }

    data class Entry(val path: String, val size: Int?) {
        val isDirectory: Boolean get() = size == null
    }

    private val mounts: List<String>
    private val contents: Map<String, String>

    init {
        if (snapshot.scope != scope || scope.isEmpty() || snapshot.mounts.size > 64) {
            throw AgentRuntimeException("Read-only mounts do not belong to the runtime scope or exceed limits")
        }
        val files = mutableMapOf<String, String>()
        val paths = mutableListOf<String>()
        for (mount in snapshot.mounts) {
            if (mount.access != "readOnly" || !validPath(mount.path) || reservedPaths.any { overlaps(it, mount.path) } || paths.any { overlaps(it, mount.path) }) {
                throw AgentRuntimeException("Invalid or overlapping read-only mount: ${mount.path}")
            }
            paths += mount.path
            for ((path, text) in mount.files) {
                if (!validPath(path) || text.toByteArray().size > VirtualFileSystem.MAXIMUM_READ_BYTES) throw AgentRuntimeException("Invalid or oversized read-only file: $path")
                files["${mount.path}/$path"] = text
            }
        }
        if (files.size > 64 || files.values.sumOf { it.toByteArray().size } > 512 * 1024 || files.keys.any { path -> files.keys.any { it.startsWith("$path/") } }) {
            throw AgentRuntimeException("Read-only files contain conflicting paths or exceed limits")
        }
        mounts = paths.sorted()
        contents = files
        OxLog.info("ReadOnlyFiles.mount", "scope" to scope, "mounts" to mounts.size, "files" to files.size)
    }

    fun owns(path: String): Boolean = validPath(path) && mounts.any { overlaps(it, path) }

    fun text(path: String): String = contents[path]?.takeIf { validPath(path) } ?: throw VirtualFileSystem.Error.NotFile(path)

    fun isDirectory(path: String): Boolean =
        path.isEmpty() || path in mounts || mounts.any { it.startsWith("$path/") } || contents.keys.any { it.startsWith("$path/") }

    fun paths(under: String = ""): List<String> {
        if (under.isNotEmpty() && contents[under] == null && !isDirectory(under)) throw VirtualFileSystem.Error.InvalidPath(under)
        return contents.keys.filter { under.isEmpty() || it == under || it.startsWith("$under/") }.sorted()
    }

    fun entries(under: String = ""): List<Entry> {
        if (!isDirectory(under)) throw VirtualFileSystem.Error.NotDirectory(under)
        val prefix = if (under.isEmpty()) "" else "$under/"
        val descendants = paths(under) + mounts.filter { it.startsWith(prefix) }
        return descendants.map { it.removePrefix(prefix).substringBefore('/') }.toSortedSet().map { child ->
            val relative = prefix + child
            Entry(relative, contents[relative]?.toByteArray()?.size)
        }
    }

    private companion object {
        val component = Regex("^[a-zA-Z0-9][a-zA-Z0-9._-]*$")

        fun overlaps(lhs: String, rhs: String) = lhs == rhs || lhs.startsWith("$rhs/") || rhs.startsWith("$lhs/")

        fun validPath(path: String) = path.isNotEmpty() && path.split('/').all(component::matches)
    }
}

private val snapshotJson = Json { ignoreUnknownKeys = true }

suspend fun AgentRuntime.fileMounts(scope: String): ReadOnlyFiles {
    val text = command(buildJsonObject { put("action", "fileMounts") }).toString()
    if (text.toByteArray().size > 1024 * 1024) throw AgentRuntimeException("Read-only mount snapshot exceeds size limit")
    val snapshot = snapshotJson.decodeFromString(ReadOnlyFiles.Snapshot.serializer(), text)
    return ReadOnlyFiles(snapshot, scope, VirtualFileSystem.hostRoots + listOf("app", "mounts", "files", "history", "chats", "skill-selections.json"))
}

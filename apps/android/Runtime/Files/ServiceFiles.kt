package ai.openox.ox.runtime.files

import ai.openox.ox.diagnostics.OxLog
import ai.openox.ox.runtime.LocalHost
import ai.openox.ox.runtime.durable.AgentRuntimeException
import ai.openox.ox.runtime.services.mcp.RemoteMCPClient
import ai.openox.ox.runtime.services.mcp.RemoteMCPError
import ai.openox.ox.runtime.services.mcp.RemoteMCPFileCapabilities
import ai.openox.ox.runtime.services.mcp.RemoteMCPResourceContent
import ai.openox.ox.runtime.services.mcp.RemoteMCPResourceEntry
import ai.openox.ox.runtime.services.mcp.RemoteMCPResourcePath
import java.util.Base64
import kotlin.coroutines.coroutineContext
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.*

private sealed interface ServiceNode {
    data object Directory : ServiceNode
    data class Resource(val entry: RemoteMCPResourceEntry) : ServiceNode
    data class DynamicSkillFile(val uri: String) : ServiceNode
}

private class ServiceFileFailure(val code: String, message: String) : Exception(message)

private class ServiceTree {
    val nodes = mutableMapOf<String, ServiceNode>()
    val children = mutableMapOf<String, MutableSet<String>>()
    var truncated = false

    fun insert(components: List<String>, node: ServiceNode) {
        if (components.isEmpty()) return
        for (index in 0 until components.lastIndex) {
            val parent = components.take(index).joinToString("/")
            children.getOrPut(parent) { mutableSetOf() }.add(components[index])
            val path = components.take(index + 1).joinToString("/")
            val previous = nodes[path]
            if (previous is ServiceNode.Resource) {
                nodes[path] = ServiceNode.Directory
                insert(components.take(index + 1) + RemoteMCPResourcePath.value, previous)
            } else if (previous == null) nodes[path] = ServiceNode.Directory
        }
        val path = components.joinToString("/")
        if (nodes[path] == ServiceNode.Directory) {
            insert(components + RemoteMCPResourcePath.value, node)
            return
        }
        children.getOrPut(components.dropLast(1).joinToString("/")) { mutableSetOf() }.add(components.last())
        nodes[path] = node
    }
}

internal suspend fun LocalHost.hasServiceFiles(conversation: Int): Boolean = services.attachedMcp(conversation).isNotEmpty()

internal suspend fun LocalHost.serviceFileBackend(conversation: Int, operation: String, path: String, arguments: JsonObject, requestedPath: String): JsonElement {
    val parts = path.split('/')
    if (parts.first() != "services" || parts.any { it.isEmpty() || it == "." || it == ".." }) return serviceFileError("not_found", "Service file not found")
    try {
        val attached = services.attachedMcp(conversation)
        val mcp = services.mcp
        val value = if (parts.size == 1) {
            when (operation) {
                "info" -> serviceInfo(path, true)
                "list" -> JsonArray(attached.filter { mcp != null && !mcp.connection(it).resolve().files.isEmpty }.sortedBy { it.domain }.map { serviceInfo("services/${it.domain}", true) })
                "read" -> throw ServiceFileFailure("is_directory", "Cannot read a directory")
                else -> throw ServiceFileFailure("permission_denied", "Service files are read-only")
            }
        } else {
            val missing = ServiceFileFailure("not_found", "Attach an MCP service that exposes resources or skills to browse services/${parts[1]}/")
            val definition = attached.firstOrNull { it.domain == parts[1] } ?: throw missing
            val connection = mcp?.connection(definition) ?: throw missing
            val files = connection.resolve().files
            if (files.isEmpty) throw missing
            connection.withClient { client ->
                val tree = serviceTree(client, files, definition.domain, parts.drop(2))
                serviceValue(operation, path, tree, client, arguments["includeImage"] == JsonPrimitive(true))
            }
        }
        coroutineContext.ensureActive()
        OxLog.info("ServiceFiles.$operation", "path" to path, "requested" to (path == requestedPath))
        return buildJsonObject { put("value", value) }
    } catch (error: CancellationException) {
        throw error
    } catch (error: ServiceFileFailure) {
        return serviceFileError(error.code, error.message.orEmpty())
    } catch (error: Exception) {
        OxLog.error("ServiceFiles.$operation", error, "path" to path)
        throw error
    }
}

internal suspend fun LocalHost.serviceFileMedia(conversation: Int, path: String): Triple<String, String, ByteArray> {
    val parts = path.split('/')
    val missing = AgentRuntimeException("Service file not found: $path")
    if (parts.size < 3 || parts.first() != "services") throw missing
    val definition = services.attachedMcp(conversation).firstOrNull { it.domain == parts[1] } ?: throw missing
    val connection = services.mcp?.connection(definition) ?: throw missing
    val files = connection.resolve().files
    val (data, type) = connection.withClient { serviceData(path, serviceTree(it, files, definition.domain, parts.drop(2)), it) }
    if (data.size > 10 * 1024 * 1024) throw FileError.FileTooLarge(data.size.toLong(), 10L * 1024 * 1024)
    val name = if (parts.last() == RemoteMCPResourcePath.value) parts[parts.lastIndex - 1] else parts.last()
    return Triple(name, type ?: android.webkit.MimeTypeMap.getSingleton().getMimeTypeFromExtension(name.substringAfterLast('.', "")) ?: "application/octet-stream", data)
}

private suspend fun serviceTree(client: RemoteMCPClient, files: RemoteMCPFileCapabilities, domain: String, path: List<String>): ServiceTree {
    val tree = ServiceTree()
    for (section in listOf("resources", "skills")) {
        if (!(if (section == "resources") files.resources else files.skills) || (path.isNotEmpty() && path.first() != section)) continue
        tree.insert(listOf(section), ServiceNode.Directory)
        if (path.firstOrNull() != section) continue
        var cursor: String? = null
        var count = 0
        for (pageIndex in 0 until 20) {
            val page = client.page("$section/list", section, cursor)
            for (item in page.first) {
                val fields = item as? JsonObject ?: throw RemoteMCPError("Invalid MCP response")
                if (section == "resources") {
                    val uri = fields.text("uri")?.takeIf { it.isNotEmpty() } ?: throw RemoteMCPError("Invalid MCP response")
                    tree.insert(listOf(section) + RemoteMCPResourcePath.components(uri), ServiceNode.Resource(RemoteMCPResourceEntry(uri, fields.text("mimeType"), fields.int("size"), null)))
                } else insertSkill(fields, tree, client, files, path.getOrNull(1))
                count++
            }
            cursor = page.second
            if (cursor == null || count >= 5_000) break
        }
        tree.truncated = tree.truncated || cursor != null
    }
    if (tree.truncated) OxLog.info("ServiceFiles.list", "truncated" to true, "domain" to domain)
    return tree
}

private suspend fun insertSkill(fields: JsonObject, tree: ServiceTree, client: RemoteMCPClient, files: RemoteMCPFileCapabilities, wanted: String?) {
    val uri = fields.text("uri")
    val name = RemoteMCPResourcePath.skillName((fields["frontmatter"] as? JsonObject)?.text("name"))
    if (uri == null || !uri.endsWith("/SKILL.md") || name == null) {
        OxLog.info("ServiceFiles.skill", "skipped" to true, "reason" to "invalid")
        return
    }
    val base = uri.removeSuffix("SKILL.md")
    tree.insert(listOf("skills", name), ServiceNode.Directory)
    if (wanted != null && wanted != name) return
    val manifest = fields["resources"]
    if (manifest is JsonArray) {
        for (item in manifest) {
            val file = item as? JsonObject ?: continue
            val fileURI = file.text("uri")?.takeIf { it.startsWith(base) } ?: continue
            val relative = fileURI.removePrefix(base).split('/').filter { it.isNotEmpty() }.map(RemoteMCPResourcePath::encode)
            if (relative.isNotEmpty()) tree.insert(listOf("skills", name) + relative, ServiceNode.Resource(RemoteMCPResourceEntry(fileURI, file.text("mimeType"), file.int("size"), file.text("digest"))))
        }
    } else if (manifest == JsonPrimitive("dynamic")) {
        tree.insert(listOf("skills", name, "SKILL.md"), ServiceNode.DynamicSkillFile(uri))
        if (files.skillDirectories && wanted == name) insertDynamicDirectory(base.removeSuffix("/"), base, listOf("skills", name), tree, client, 0)
    } else throw RemoteMCPError("MCP protocol error: skill $name has no resource manifest")
}

private suspend fun insertDynamicDirectory(uri: String, base: String, prefix: List<String>, tree: ServiceTree, client: RemoteMCPClient, depth: Int) {
    if (depth >= 8) { tree.truncated = true; return }
    var cursor: String? = null
    for (pageIndex in 0 until 20) {
        val page = client.page("resources/directory/read", "resources", cursor, mapOf("uri" to JsonPrimitive(uri)))
        for (item in page.first) {
            val fields = item as? JsonObject ?: continue
            val child = fields.text("uri")?.takeIf { it.startsWith(base) } ?: continue
            val relative = child.removePrefix(base).split('/').filter { it.isNotEmpty() }.map(RemoteMCPResourcePath::encode)
            if (relative.isEmpty()) continue
            if (fields.text("mimeType") == "inode/directory") {
                tree.insert(prefix + relative, ServiceNode.Directory)
                insertDynamicDirectory(child, base, prefix, tree, client, depth + 1)
            } else if (child != base + "SKILL.md") tree.insert(prefix + relative, ServiceNode.DynamicSkillFile(child))
        }
        cursor = page.second
        if (cursor == null) return
    }
    tree.truncated = true
}

private suspend fun serviceValue(operation: String, path: String, tree: ServiceTree, client: RemoteMCPClient, includeImage: Boolean): JsonElement {
    val relative = path.split('/').drop(2).joinToString("/")
    val prefix = path.split('/').take(2).joinToString("/")
    val node = if (relative.isEmpty()) ServiceNode.Directory else tree.nodes[relative]
        ?: throw ServiceFileFailure("not_found", if (tree.truncated) "Service file not found in the bounded listing" else "Service file not found")
    return when (operation) {
        "info" -> serviceInfo(path, node == ServiceNode.Directory, (node as? ServiceNode.Resource)?.entry?.size)
        "list" -> {
            if (node != ServiceNode.Directory) throw ServiceFileFailure("not_directory", "Not a directory")
            JsonArray(tree.children[relative].orEmpty().sorted().map { child ->
                val key = listOf(relative, child).filter { it.isNotEmpty() }.joinToString("/")
                val value = tree.nodes[key] ?: ServiceNode.Directory
                serviceInfo("$prefix/$key", value == ServiceNode.Directory, (value as? ServiceNode.Resource)?.entry?.size)
            })
        }
        "read" -> {
            val (data, mimeType) = serviceData(path, tree, client)
            val image = if (includeImage && mimeType?.startsWith("image/", true) == true) withContext(Dispatchers.Default) { runCatching { ImagePreparer.prepare(data) }.getOrNull() } else null
            if (image != null) {
                buildJsonObject { put("type", "image"); put("data", Base64.getEncoder().encodeToString(image.data)); put("mimeType", image.mimeType); put("note", "Image read from $path.") }
            } else {
                val text = runCatching { Charsets.UTF_8.newDecoder().decode(java.nio.ByteBuffer.wrap(data)).toString() }.getOrNull()
                buildJsonObject {
                    put("path", path); put("text", text?.let(::JsonPrimitive) ?: JsonNull); put("truncated", false)
                    put("unsupported", if (text == null) JsonPrimitive("Binary MCP resource (${mimeType ?: "unknown type"}, ${data.size} bytes); attach it with ox.fs.attach.") else JsonNull)
                }
            }
        }
        else -> throw ServiceFileFailure("permission_denied", "Service files are read-only")
    }
}

private suspend fun serviceData(path: String, tree: ServiceTree, client: RemoteMCPClient): Pair<ByteArray, String?> =
    when (val node = tree.nodes[path.split('/').drop(2).joinToString("/")]) {
        is ServiceNode.Resource -> {
            val data = RemoteMCPResourceContent.data(client.readResource(node.entry.uri), node.entry.uri)
            RemoteMCPResourceContent.verify(data, node.entry)
            data to node.entry.mimeType
        }
        is ServiceNode.DynamicSkillFile -> {
            val contents = client.readResource(node.uri)
            RemoteMCPResourceContent.data(contents, node.uri) to (contents.firstOrNull() as? JsonObject)?.text("mimeType")
        }
        ServiceNode.Directory -> throw ServiceFileFailure("is_directory", "Cannot read a directory")
        null -> throw ServiceFileFailure("not_found", "Service file not found")
    }

private fun JsonObject.text(key: String) = (this[key] as? JsonPrimitive)?.contentOrNull
private fun JsonObject.int(key: String) = (this[key] as? JsonPrimitive)?.intOrNull
private fun serviceInfo(path: String, directory: Boolean, size: Int? = null) = buildJsonObject {
    put("path", path); put("name", path.substringAfterLast('/')); put("kind", if (directory) "directory" else "file")
    put("size", if (directory) JsonPrimitive(0) else size?.let(::JsonPrimitive) ?: JsonNull); put("mtimeMs", 0)
}
private fun serviceFileError(code: String, message: String) = buildJsonObject { putJsonObject("error") { put("code", code); put("message", message) } }

package ai.openox.ox.runtime.services.repository

import ai.openox.ox.diagnostics.OxLog
import ai.openox.ox.runtime.services.repository.Repository.Provenance
import ai.openox.ox.runtime.vm.OxFunctionError
import java.io.ByteArrayOutputStream
import java.security.MessageDigest
import java.util.zip.ZipEntry
import java.util.zip.ZipOutputStream
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.add
import kotlinx.serialization.json.addJsonObject
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonArray

/** ox.repository.*, as iOS OxRepositories and ServiceOperations. Approval runs before [call] through the shared Action gate. */
internal class OxRepositories(
    private val repository: Repository,
    /** Resolves an ox.user.input sensitive-field reference for [serviceID] in [conversation] to its value. */
    private val oneTimeSecret: (conversation: Int, key: String, serviceID: String) -> String?,
    private val tokens: RepositoryTokens,
    /** Writes [bytes] as a conversation file and returns its virtual path. */
    private val writeExport: suspend (conversation: Int, name: String, bytes: ByteArray) -> String,
    private val changed: suspend () -> Unit,
) {
    suspend fun call(conversation: Int, name: String, arguments: JsonObject): JsonElement = try {
        when (name) {
            "ox.repository.list" -> list()
            "ox.repository.conflicts" -> conflicts(arguments)
            "ox.repository.resolve" -> resolve(arguments)
            "ox.repository.connect" -> connect(conversation, arguments)
            "ox.repository.sync" -> sync(arguments)
            "ox.repository.enable" -> enable(arguments)
            "ox.repository.disconnect" -> disconnect(arguments)
            "ox.repository.export" -> export(conversation, arguments)
            else -> throw OxFunctionError("unavailable", "$name is not available on this device yet")
        }
    } catch (error: Repository.Failure) {
        throw OxFunctionError("repository_failed", error.message ?: "The repository operation failed")
    } catch (error: IllegalStateException) {
        throw OxFunctionError("repository_failed", error.message ?: "The repository operation failed")
    }

    suspend fun list(): JsonObject {
        val catalog = repository.monoRepository()
        return buildJsonObject {
            put("status", "ready")
            putJsonArray("repositories") {
                catalog.repositories.take(LIMIT).forEach { descriptor ->
                    addJsonObject {
                        put("id", descriptor.id)
                        put("path", descriptor.path)
                        put("name", descriptor.name)
                        put("provenance", descriptor.provenance.raw)
                        put("enabled", descriptor.isEnabled)
                        put("state", if (descriptor.state == Repository.State.Ready) "ready" else "failed")
                        put("serviceCount", descriptor.serviceCount)
                        put("skillCount", descriptor.skills.size)
                        putJsonArray("disabledServices") { descriptor.services.filter { !it.isEnabled }.forEach { add(it.runtimeID) } }
                    }
                }
            }
            put("truncated", catalog.repositories.size > LIMIT)
        }
    }

    private suspend fun conflicts(arguments: JsonObject): JsonObject {
        val compare = (arguments["compare"] as? JsonPrimitive)?.booleanOrNull == true
        val service = arguments.text("service")?.let(::conflictServiceID)
        if (compare && service == null) throw OxFunctionError("invalid_arguments", "Source comparison requires an exact service from ox.repository.conflicts.")
        val conflicts = repository.monoRepository().conflicts.filter { service == null || it.serviceID == service }
        return buildJsonObject {
            putJsonArray("conflicts") {
                conflicts.take(LIMIT_CONFLICTS).forEach { conflict ->
                    addJsonObject {
                        put("service", conflict.serviceID)
                        put("selectedRepository", conflict.selectedRepositoryID)
                        putJsonArray("candidates") {
                            conflict.candidates.forEach { candidate ->
                                addJsonObject {
                                    put("repository", candidate.repositoryID)
                                    put("name", candidate.repositoryName)
                                    put("path", candidate.path)
                                }
                            }
                        }
                    }
                }
            }
            put("truncated", conflicts.size > LIMIT_CONFLICTS)
            if (compare && service != null) put("comparison", compareSources(service))
        }
    }

    /** File hashes of each candidate source, as iOS Repository.compareSources. */
    private suspend fun compareSources(service: String): JsonObject = withContext(Dispatchers.IO) {
        val sources = repository.candidateSources[service]?.takeIf { it.size > 1 } ?: throw Repository.Failure("Service source conflict is no longer available; inspect conflicts again.")
        val sets = sources.map { source ->
            source.root.walkTopDown().filter { it.isFile }.associate { file ->
                if (java.nio.file.Files.isSymbolicLink(file.toPath())) throw Repository.Failure("Symbolic links are not supported")
                val bytes = file.readBytes()
                file.relativeTo(source.root).invariantSeparatorsPath to (bytes.size to MessageDigest.getInstance("SHA-256").digest(bytes).joinToString("") { "%02x".format(it) })
            }
        }
        buildJsonObject {
            put("identical", sets.drop(1).all { it == sets.first() })
            putJsonArray("candidates") {
                sources.zip(sets).forEach { (source, files) ->
                    addJsonObject {
                        put("repository", source.repositoryID)
                        putJsonArray("files") {
                            files.toSortedMap().forEach { (path, value) ->
                                addJsonObject {
                                    put("path", path)
                                    put("bytes", value.first)
                                    put("sha256", value.second)
                                }
                            }
                        }
                    }
                }
            }
        }
    }

    private suspend fun resolve(arguments: JsonObject): JsonObject {
        val service = conflictServiceID(arguments.required("service"))
        val target = arguments.required("repository")
        val changed = repository.lock.withLock { repository.setResolution(service, target) }
        if (changed) changed()
        return buildJsonObject {
            put("service", service)
            put("selectedRepository", target)
            put("reloadRequired", false)
        }
    }

    private suspend fun connect(conversation: Int, arguments: JsonObject): JsonObject {
        val origin = arguments.required("origin").trim()
        val commit = arguments.text("commit")?.trim()?.lowercase()
        val mounted = origin.startsWith("mounts/") || origin.startsWith("files/")
        if (commit != null && (mounted || !isCommitHash(commit))) {
            throw OxFunctionError("invalid_arguments", "ox.repository.connect: commit must be a full 40-character hash and applies only to Git URLs")
        }
        if (!mounted) runCatching { validateOrigin(origin) }.getOrElse {
            throw OxFunctionError("invalid_arguments", "ox.repository.connect: use an HTTPS Git URL without credentials or a fragment, or mounts/<grant-id>[/subfolder]")
        }
        val token = (arguments["token"] as? JsonObject)?.text("\$secret")?.let { key ->
            val host = runCatching { java.net.URI(origin).host }.getOrNull()
            if (mounted || host == null) null else oneTimeSecret(conversation, key, "git:$host")
                ?: throw OxFunctionError("invalid_arguments", "ox.repository.connect: token must be the reference that ox.user.input returned in this conversation for a sensitive field with serviceID git:<origin host>")
        }
        val id = repository.lock.withLock {
            if (mounted) repository.connectMountedRepository(origin)
            else repository.install(origin, commit, token ?: repository.configuration.repositories.firstOrNull { it.origin == origin }?.let { tokens.read(it.id, origin) }) { saved ->
                token?.let { tokens.save(saved, origin, it) }
            }
        }
        changed()
        val descriptor = repository.monoRepository().repositories.firstOrNull { it.id == id && it.state == Repository.State.Ready }
            ?: throw Repository.Failure("The repository was installed but could not be loaded")
        return buildJsonObject {
            put("id", descriptor.id)
            put("name", descriptor.name)
            put("origin", origin)
            put("commit", commit)
            put("serviceCount", descriptor.serviceCount)
            put("skillCount", descriptor.skills.size)
            put("connected", true)
        }
    }

    private suspend fun selected(id: String, operation: String, remoteOnly: Boolean): Repository.Descriptor =
        repository.monoRepository().repositories.firstOrNull { it.id == id && (!remoteOnly || it.provenance == Provenance.Remote || it.provenance == Provenance.Mounted) }
            ?: throw OxFunctionError(
                "invalid_arguments",
                if (remoteOnly) "ox.repository.$operation: select a remote or mounted repository ID from ox.repository.list"
                else "ox.repository.$operation: select an existing repository ID from ox.repository.list",
            )

    private suspend fun sync(arguments: JsonObject): JsonObject {
        val chosen = selected(arguments.required("repository"), "sync", remoteOnly = true)
        val origin = chosen.origin
        repository.lock.withLock { repository.update(chosen.id, origin?.let { tokens.read(chosen.id, it) }) }
        changed()
        val synced = repository.monoRepository().repositories.firstOrNull { it.id == chosen.id && it.state == Repository.State.Ready }
            ?: throw Repository.Failure("The repository was updated but could not be loaded")
        return buildJsonObject {
            put("id", synced.id)
            put("name", synced.name)
            put("serviceCount", synced.serviceCount)
            put("skillCount", synced.skills.size)
            put("synced", true)
        }
    }

    private suspend fun enable(arguments: JsonObject): JsonObject {
        val enabled = (arguments["enabled"] as? JsonPrimitive)?.booleanOrNull ?: throw OxFunctionError("invalid_arguments", "Provide enabled")
        val chosen = selected(arguments.required("repository"), "enable", remoteOnly = false)
        val service = arguments.text("service")?.let(::conflictServiceID)
        if (service != null) {
            val previous = chosen.services.firstOrNull { it.runtimeID == service }
                ?: throw OxFunctionError("invalid_arguments", "ox.repository.enable: select an existing repository ID and one of its services from ox.repository.list")
            repository.lock.withLock { repository.setServiceEnabled(chosen.id, service, enabled) }
            changed()
            val updated = repository.monoRepository().repositories.first { it.id == chosen.id }
            return buildJsonObject {
                put("id", chosen.id)
                put("service", service)
                put("enabled", enabled)
                put("changed", previous.isEnabled != enabled)
                put("serviceCount", updated.services.count { it.isEnabled })
                put("skillCount", updated.skills.size)
            }
        }
        repository.lock.withLock { repository.setEnabled(chosen.id, enabled) }
        changed()
        val updated = repository.monoRepository().repositories.first { it.id == chosen.id }
        return buildJsonObject {
            put("id", updated.id)
            put("enabled", updated.isEnabled)
            put("changed", chosen.isEnabled != updated.isEnabled)
            put("serviceCount", updated.serviceCount)
            put("skillCount", updated.skills.size)
        }
    }

    private suspend fun disconnect(arguments: JsonObject): JsonObject {
        val chosen = selected(arguments.required("repository"), "disconnect", remoteOnly = true)
        repository.lock.withLock { repository.remove(chosen.id) }
        if (chosen.provenance == Provenance.Remote) runCatching { tokens.remove(chosen.id) }.onFailure { OxLog.warning("repository.token.cleanupFailed", "id" to chosen.id) }
        changed()
        return buildJsonObject {
            put("id", chosen.id)
            put("disconnected", true)
        }
    }

    /** Packages chosen Local services and skills into a zip in the conversation, as iOS exportRepository and exportLocalPackage. */
    private suspend fun export(conversation: Int, arguments: JsonObject): JsonObject {
        val name = arguments.required("name").trim()
        val services = (arguments["services"] as? JsonArray).orEmpty().mapNotNull { (it as? JsonPrimitive)?.contentOrNull }
            .map { id -> listOf("web:", "api:", "mcp:").firstOrNull(id::startsWith)?.let { id.removePrefix(it) } ?: id }
        val skills = (arguments["skills"] as? JsonArray).orEmpty().mapNotNull { (it as? JsonPrimitive)?.contentOrNull }
        if (name.isEmpty() || name.length > 100 || (services.isEmpty() && skills.isEmpty()) || services.toSet().size != services.size || skills.toSet().size != skills.size) {
            throw OxFunctionError("invalid_arguments", "ox.repository.export: pass a name and at least one distinct Local service ID or skill name")
        }
        val (manifest, files) = withContext(Dispatchers.IO) { repository.exportLocalPackage(name, services, skills) }
        val archive = ByteArrayOutputStream().also { bytes ->
            ZipOutputStream(bytes).use { zip ->
                files.forEach { (path, data) ->
                    zip.putNextEntry(ZipEntry(path))
                    zip.write(data)
                    zip.closeEntry()
                }
            }
        }.toByteArray()
        if (archive.size > MAX_ARCHIVE) throw OxFunctionError("invalid_arguments", "ox.repository.export: the archive exceeds the file size limit")
        val path = writeExport(conversation, "$name.zip", archive)
        OxLog.info("repository.export", "services" to manifest.services.size, "skills" to manifest.skills.size, "files" to files.size, "bytes" to archive.size)
        return buildJsonObject {
            put("path", path)
            put("name", manifest.name)
            putJsonArray("services") { manifest.services.forEach { add(it.rawValue) } }
            putJsonArray("skills") { manifest.skills.forEach { add(it) } }
            put("manifest", manifest.json())
            putJsonArray("files") { files.forEach { add(it.first) } }
            put("bytes", archive.size)
            put("exported", true)
        }
    }

    private fun conflictServiceID(service: String) = runCatching { Repository.ServiceID.parse(service).runtimeID }.getOrDefault(service)

    private fun JsonObject.text(key: String): String? = (this[key] as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull
    private fun JsonObject.required(key: String): String = text(key)?.takeIf { it.isNotEmpty() } ?: throw OxFunctionError("invalid_arguments", "Provide $key")

    private companion object {
        const val LIMIT = 50
        const val LIMIT_CONFLICTS = 100
        const val MAX_ARCHIVE = 32 * 1024 * 1024
        @Suppress("unused") val NULL = JsonNull
    }
}

/** Repository access tokens kept encrypted per Profile and bound to the repository's origin, as iOS Secret repository tokens. */
interface RepositoryTokens {
    fun read(repositoryId: String, origin: String): String?
    fun save(repositoryId: String, origin: String, token: String)
    fun remove(repositoryId: String)
}

package ai.openox.ox.runtime.services.repository

import ai.openox.ox.diagnostics.OxLog
import ai.openox.ox.runtime.RuntimeProtocols
import ai.openox.ox.runtime.repository
import ai.openox.ox.runtime.skills.Skill
import ai.openox.ox.runtime.skills.SkillFiles
import ai.openox.ox.runtime.skills.SkillOwner
import java.io.File
import java.security.MessageDigest
import java.util.UUID
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.intOrNull

/**
 * The Profile's service repositories: bundled, Local, connected Git snapshots and mounted folders, with source selection
 * and conflicts, as iOS Repository. Configuration is the Profile's .ox/service-repositories.json in the iOS format.
 */
class Repository(
    private val bundledRoot: File,
    val repositoriesRoot: File,
    val configurationFile: File,
    val repositoryStaging: File,
    internal val mounted: MountedRepositoryStore,
    internal val mountedRoot: suspend (grantId: String, relativePath: List<String>) -> File,
) {
    enum class ServiceKind(val raw: String) {
        Web("web"), Api("api"), IOS("ios"), Mcp("mcp");

        companion object {
            fun of(raw: String) = entries.firstOrNull { it.raw == raw }
        }
    }

    enum class Provenance(val raw: String, val selectionPriority: Int) {
        Bundled("bundled", 0), Local("local", 1), Development("development", 2), Remote("remote", 3), Mounted("mounted", 4)
    }

    sealed interface State {
        data object Ready : State
        data class Failed(val message: String) : State
    }

    data class ServiceReference(val id: String, val runtimeID: String, val isEnabled: Boolean)

    data class Descriptor(
        val id: String,
        val name: String,
        val origin: String?,
        val lastSyncedAt: Long?,
        val isEnabled: Boolean,
        val provenance: Provenance,
        val services: List<ServiceReference>,
        val state: State,
        val skills: List<String> = emptyList(),
        val directoryName: String? = null,
    ) {
        val serviceCount: Int get() = services.size
        val path: String get() = "repositories/$id"
    }

    data class Conflict(val serviceID: String, val candidates: List<Candidate>, val selectedRepositoryID: String?) {
        data class Candidate(val repositoryID: String, val repositoryName: String, val path: String)
    }

    data class ActiveSource(val kind: ServiceKind, val root: File, val repositoryID: String, val provenance: Provenance)

    data class MonoRepository(val repositories: List<Descriptor>, val conflicts: List<Conflict>, val active: Map<String, ActiveSource>, val skills: List<Skill> = emptyList())

    class Failure(message: String) : Exception(message)

    data class ServiceID(val rawValue: String, val kind: ServiceKind, val identity: String) {
        val runtimeID: String get() = if (kind == ServiceKind.IOS) rawValue else identity
        val path: String get() = "${kind.raw}/$identity"

        companion object {
            private val PATTERN = Regex("^(?:web|api|ios|mcp):[a-z0-9](?:[a-z0-9._-]*[a-z0-9])?$")

            fun parse(raw: String): ServiceID {
                if (raw.length > 253 || !PATTERN.matches(raw)) throw Failure("Invalid service identity")
                val kind = ServiceKind.of(raw.substringBefore(':')) ?: throw Failure("Invalid service identity")
                return ServiceID(raw, kind, raw.substringAfter(':'))
            }

            fun of(kind: ServiceKind, runtimeID: String) = parse(if (kind == ServiceKind.IOS && runtimeID.startsWith("ios:")) runtimeID else "${kind.raw}:$runtimeID")
        }
    }

    data class Package(val version: Int, val name: String, val contentHash: String?, val services: List<ServiceID>, val skills: List<String> = emptyList(), val validators: List<String>? = null) {
        fun json(): String = buildString {
            val encode = { value: String -> JsonPrimitive(value).toString().replace("\\/", "/") }
            append("{\n")
            contentHash?.let { append("  \"contentHash\" : ${encode(it)},\n") }
            append("  \"name\" : ${encode(name)},\n")
            append("  \"services\" : ${list(services.map { it.rawValue }, encode)},\n")
            append("  \"skills\" : ${list(skills, encode)},\n")
            validators?.let { append("  \"validators\" : ${list(it, encode)},\n") }
            append("  \"version\" : $version\n}\n")
        }

        private fun list(values: List<String>, encode: (String) -> String) =
            if (values.isEmpty()) "[\n\n  ]" else values.joinToString(",\n", "[\n", "\n  ]") { "    ${encode(it)}" }

        companion object {
            fun empty(name: String) = Package(RuntimeProtocols.repository.last(), name, null, emptyList())
        }
    }

    @Serializable
    data class InstalledRepository(val id: String, val origin: String, val isEnabled: Boolean, val directoryName: String? = null, val commit: String? = null)

    @Serializable
    data class Configuration(
        val formatVersion: Int = 1,
        val bundledEnabled: Boolean = true,
        val localEnabled: Boolean = true,
        val developmentEnabled: Boolean = true,
        val repositories: List<InstalledRepository> = emptyList(),
        val resolutions: Map<String, String> = emptyMap(),
        val disabledServices: Map<String, List<String>> = emptyMap(),
    ) {
        fun isServiceEnabled(serviceID: String, repositoryID: String) = disabledServices[repositoryID]?.contains(serviceID) != true
    }

    private class Loaded(val descriptor: Descriptor, val root: File, val pkg: Package)

    internal val lock = Mutex()
    internal var configuration: Configuration = Configuration()
    @Volatile
    var catalog: MonoRepository = MonoRepository(emptyList(), emptyList(), emptyMap())
        private set

    val localRoot: File get() = repositoryDirectory(LOCAL_ID)

    /** Loads configuration and materializes Local, as iOS prepareStorage. */
    fun prepareStorage() {
        configuration = loadConfiguration(configurationFile)
        recoverSnapshotBackups()
        materializeLocalRepository()
    }

    suspend fun monoRepository(): MonoRepository = lock.withLock { reload() }

    internal suspend fun reload(): MonoRepository {
        val application = listOf(loadBundled(), loadLocal()) + configuration.repositories.map(::loadInstalled)
        val mountedRecords = runCatching { mounted.records() }.getOrDefault(emptyList())
        val mountedLoaded = mountedRecords.map { loadMounted(it) }
        val available = application + mountedLoaded
        val ready = available.filter { it.descriptor.state == State.Ready }
        val (selected, conflicts) = select(ready)
        val active = selected.associate { (loaded, service) ->
            service.runtimeID to ActiveSource(service.kind, File(loaded.root, service.path), loaded.descriptor.id, loaded.descriptor.provenance)
        }
        fileRoots = application.associate { it.descriptor.id to it.root } + mountedLoaded.filter { it.descriptor.state == State.Ready }.associate { it.descriptor.id to it.root }
        candidateSources = ready.filter { it.descriptor.isEnabled }.flatMap { loaded ->
            loaded.pkg.services.map { it.runtimeID to ActiveSource(it.kind, File(loaded.root, it.path), loaded.descriptor.id, loaded.descriptor.provenance) }
        }.groupBy({ it.first }, { it.second })
        val result = MonoRepository(available.map { it.descriptor.copy(skills = it.pkg.skills) }, conflicts, active, loadSkills(ready))
        catalog = result
        OxLog.info(
            "repository.monoRepository", "repositories" to result.repositories.size, "enabled" to result.repositories.count { it.isEnabled },
            "services" to active.size, "conflicts" to conflicts.size,
        )
        return result
    }

    internal var fileRoots: Map<String, File> = emptyMap()
    internal var candidateSources: Map<String, List<ActiveSource>> = emptyMap()

    /** Skills from enabled repositories, skipping bundled System skills, as iOS loadSkills. */
    private fun loadSkills(repositories: List<Loaded>): List<Skill> = repositories.filter { it.descriptor.isEnabled }.flatMap { loaded ->
        loaded.pkg.skills.filter { !(loaded.descriptor.provenance == Provenance.Bundled && it in bundledSkillNames) }.mapNotNull { name ->
            val directory = File(loaded.root, "skills/$name")
            runCatching { SkillFiles.parsed(File(directory, SkillFiles.FILE_NAME).readText(), name, SkillOwner.Repository) }
                .onFailure { OxLog.error("repository.skill.invalid", it, "name" to name, "repository" to loaded.descriptor.id) }
                .getOrNull()?.copy(repository = Triple(loaded.descriptor.id, loaded.descriptor.name, loaded.descriptor.provenance == Provenance.Local), directory = directory)
        }
    }

    private fun select(repositories: List<Loaded>): Pair<List<Pair<Loaded, ServiceID>>, List<Conflict>> {
        val candidates = mutableMapOf<String, MutableList<Pair<Loaded, ServiceID>>>()
        repositories.filter { it.descriptor.isEnabled }.forEach { loaded ->
            loaded.pkg.services.filter { configuration.isServiceEnabled(it.runtimeID, loaded.descriptor.id) }.forEach { service ->
                candidates.getOrPut(service.runtimeID) { mutableListOf() } += loaded to service
            }
        }
        val selected = mutableListOf<Pair<Loaded, ServiceID>>()
        val conflicts = mutableListOf<Conflict>()
        candidates.keys.sorted().forEach { serviceID ->
            val options = candidates.getValue(serviceID).sortedWith(
                compareBy<Pair<Loaded, ServiceID>> { it.first.descriptor.provenance.selectionPriority }.thenBy(String.CASE_INSENSITIVE_ORDER) { it.first.descriptor.name },
            )
            if (options.size == 1) {
                selected += options[0]
                return@forEach
            }
            val saved = configuration.resolutions[serviceID]
            val chosen = options.firstOrNull { it.first.descriptor.id == saved } ?: options.firstOrNull { it.first.descriptor.provenance == Provenance.Bundled }
            chosen?.let { selected += it }
            conflicts += Conflict(
                serviceID,
                options.map { (loaded, service) -> Conflict.Candidate(loaded.descriptor.id, loaded.descriptor.name, "repositories/${loaded.descriptor.id}/${service.path}") },
                chosen?.first?.descriptor?.id,
            )
        }
        return selected to conflicts
    }

    fun materializeLocalRepository() {
        val manifest = File(localRoot, "repository.json")
        if (!manifest.exists()) {
            if (localRoot.exists() && localRoot.list().orEmpty().isNotEmpty()) throw Failure("Local is missing repository.json. Your files have been kept unchanged.")
            localRoot.mkdirs()
            writePackage(Package.empty("Local"), localRoot)
            OxLog.info("repository.local.materialized")
        }
        loadPackage(localRoot, Provenance.Local)
    }

    private fun loadLocal() = loaded(runCatching { loadPackage(localRoot, Provenance.Local) }, LOCAL_ID, "Local", Provenance.Local, configuration.localEnabled, localRoot)

    private fun loadBundled() = loaded(runCatching { loadPackage(bundledRoot, Provenance.Bundled) }, BUNDLED_ID, "Built-in", Provenance.Bundled, configuration.bundledEnabled, bundledRoot)

    private fun loadInstalled(stored: InstalledRepository): Loaded {
        val root = repositoryDirectory(stored.id)
        return loaded(
            runCatching { loadPackage(root, Provenance.Remote) }, stored.id, runCatching { java.net.URI(stored.origin).host }.getOrNull() ?: "Repository",
            Provenance.Remote, stored.isEnabled, root, stored.origin, root.lastModified().takeIf { root.exists() }, stored.directoryName,
        )
    }

    private suspend fun loadMounted(record: MountedRepositoryStore.Record): Loaded {
        var root = repositoriesRoot
        val pkg = runCatching {
            root = mountedRoot(record.grantID, record.relativePath)
            loadPackage(root, Provenance.Mounted)
        }.onFailure { OxLog.error("repository.mounted.unavailable", it, "id" to record.id, "grant" to record.grantID) }
        return loaded(pkg, record.id, "mounts/${record.grantID}", Provenance.Mounted, record.isEnabled, root)
    }

    private fun loaded(
        pkg: Result<Package>, id: String, fallbackName: String, provenance: Provenance, isEnabled: Boolean, root: File,
        origin: String? = null, lastSyncedAt: Long? = null, directoryName: String? = null,
    ): Loaded {
        val value = pkg.getOrElse { Package.empty(fallbackName) }
        val state = pkg.exceptionOrNull()?.let { State.Failed(it.message ?: it.javaClass.simpleName) } ?: State.Ready
        val references = value.services.map { ServiceReference(it.rawValue, it.runtimeID, configuration.isServiceEnabled(it.runtimeID, id)) }.sortedBy { it.id }
        return Loaded(Descriptor(id, value.name, origin, lastSyncedAt, isEnabled, provenance, references, state, directoryName = directoryName), root, value)
    }

    fun repositoryDirectory(id: String): File {
        val name = if (id == LOCAL_ID) "Local" else configuration.repositories.firstOrNull { it.id == id }?.directoryName ?: id
        return File(repositoriesRoot, name)
    }

    fun saveConfiguration() = writeConfiguration(configuration, configurationFile)

    /** Restores snapshots left mid-replacement by an interrupted sync, as iOS RepositoryMigrator.recoverSnapshotBackups. */
    private fun recoverSnapshotBackups() {
        repositoryStaging.listFiles().orEmpty().filter { it.name.startsWith(BACKUP_PREFIX) }.forEach { backup ->
            val id = backup.name.removePrefix(BACKUP_PREFIX)
            if (runCatching { UUID.fromString(id) }.isFailure) return@forEach
            val name = configuration.repositories.firstOrNull { it.id == id }?.directoryName ?: id
            val original = File(repositoriesRoot, name)
            val target = if (original.exists()) File(repositoriesRoot, "$name Copy ${UUID.randomUUID()}") else original
            if (backup.renameTo(target)) OxLog.info("repository.backup.recovered", "id" to id)
        }
    }

    companion object {
        const val BUNDLED_ID = "bundled"
        const val LOCAL_ID = "local"
        const val DEVELOPMENT_ID = "development"
        internal const val BACKUP_PREFIX = "repository-backup-"
        private val LENIENT = Json { ignoreUnknownKeys = true }
        private val PRETTY = Json { prettyPrint = true; encodeDefaults = true; explicitNulls = false }
        private val HASH = Regex("^[a-f0-9]{64}$")
        private val bundledSkillNames = setOf("authenticate", "checkout", "evolve", "farm", "onboard", "visualize", "manage-providers")

        fun loadPackage(root: File, provenance: Provenance): Package {
            val manifest = File(root, "repository.json").takeIf { it.exists() } ?: File(root, "ox.json").takeIf { it.exists() }
                ?: throw Failure("The repository is missing repository.json at its root.")
            if (java.nio.file.Files.isSymbolicLink(manifest.toPath()) || manifest.length() > 512_000) throw Failure("repository.json is invalid or too large")
            val fields = runCatching { Json.parseToJsonElement(manifest.readText()) as JsonObject }.getOrNull() ?: throw Failure("repository.json is invalid")
            if (!setOf("version", "name", "contentHash", "services", "skills", "validators").containsAll(fields.keys)) throw Failure("repository.json is invalid")
            val services = fields["services"] as? JsonArray ?: throw Failure("repository.json is invalid")
            val skills = (fields["skills"] ?: JsonArray(emptyList())) as? JsonArray ?: throw Failure("repository.json is invalid")
            val validators = fields["validators"]?.let { it as? JsonArray ?: throw Failure("repository.json is invalid") }
            val version = (fields["version"] as? JsonPrimitive)?.intOrNull ?: throw Failure("repository.json is invalid")
            val name = (fields["name"] as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull ?: throw Failure("repository.json is invalid")
            val hash = fields["contentHash"]?.let { (it as? JsonPrimitive)?.takeIf { value -> value.isString }?.contentOrNull ?: throw Failure("repository.json is invalid") }
            val pkg = Package(
                version, name, hash,
                services.map { ServiceID.parse((it as? JsonPrimitive)?.takeIf { value -> value.isString }?.contentOrNull ?: throw Failure("repository.json is invalid")) },
                skills.map { (it as? JsonPrimitive)?.takeIf { value -> value.isString }?.contentOrNull ?: throw Failure("repository.json is invalid") },
                validators?.map { (it as? JsonPrimitive)?.takeIf { value -> value.isString }?.contentOrNull ?: throw Failure("repository.json is invalid") },
            )
            if (version !in RuntimeProtocols.repository) throw Failure(RuntimeProtocols.unsupported("repository.json", version, RuntimeProtocols.repository))
            if (name.isBlank() || name.length > 100 || pkg.services.size > 256 || pkg.skills.size > 256 || pkg.skills.toSet().size != pkg.skills.size ||
                !pkg.skills.all { SKILL_NAME.matches(it) && (it !in SkillFiles.reservedNames || (provenance == Provenance.Bundled && it in bundledSkillNames)) }) {
                throw Failure("repository.json metadata is invalid")
            }
            if (hash != null && !HASH.matches(hash)) throw Failure("repository.json content hash is invalid")
            val identities = mutableSetOf<String>()
            pkg.services.forEach { service ->
                if (provenance != Provenance.Bundled && service.kind == ServiceKind.IOS) throw Failure("External repositories cannot provide native iOS services")
                if (!identities.add(service.runtimeID)) throw Failure("Invalid or duplicate service ${service.rawValue}")
                if (provenance != Provenance.Local) validateService(service, root)
            }
            if (provenance != Provenance.Local) pkg.skills.forEach { skill ->
                val text = File(root, "skills/$skill/${SkillFiles.FILE_NAME}").takeIf { it.isFile }?.readText() ?: throw Failure("Skill $skill is missing SKILL.md")
                runCatching { SkillFiles.parsed(text, skill, SkillOwner.User) }.getOrElse { throw Failure("Skill $skill is invalid: ${it.message}") }
            }
            return pkg
        }

        fun writePackage(pkg: Package, root: File) = atomicWrite(File(root, "repository.json"), pkg.json())

        /** Checks one service directory's manifest identity, required files and size, as iOS validateService. */
        fun validateService(service: ServiceID, root: File) {
            val serviceRoot = File(root, service.path)
            if (!serviceRoot.canonicalPath.startsWith(root.canonicalPath + File.separator)) throw Failure("Service path escapes the repository")
            val manifest = File(serviceRoot, "service.json")
            if (!manifest.exists() && File(serviceRoot, "manifest.json").exists()) throw Failure("Service ${service.rawValue} uses the unsupported manifest.json. Rename it to service.json.")
            validateRegularFile(manifest, 512_000)
            val fields = runCatching { Json.parseToJsonElement(manifest.readText()) as JsonObject }.getOrNull()
            val identity = (fields?.get(if (service.kind == ServiceKind.Mcp) "id" else "domain") as? JsonPrimitive)?.contentOrNull
            if (identity != service.runtimeID) throw Failure("Manifest identity mismatch for ${service.rawValue}")
            if (service.kind == ServiceKind.Web || service.kind == ServiceKind.Api) validateRegularFile(File(serviceRoot, "actions.js"), 1_000_000)
            var total = 0L
            serviceRoot.walkTopDown().onEnter { !it.name.startsWith(".") || it == serviceRoot }.forEach { file ->
                if (java.nio.file.Files.isSymbolicLink(file.toPath())) throw Failure("Symbolic links are not supported")
                if (file.isFile) total += file.length()
                if (total > 4_000_000) throw Failure("Service ${service.rawValue} is too large")
            }
        }

        fun validateRegularFile(file: File, maximumSize: Long) {
            if (java.nio.file.Files.isSymbolicLink(file.toPath()) || !file.isFile || file.length() > maximumSize) throw Failure("Invalid file ${file.name}")
        }

        /** SHA-256 over every file path and its bytes under [paths], as iOS contentHash. */
        fun contentHash(root: File, paths: List<String>): String {
            val digest = MessageDigest.getInstance("SHA-256")
            paths.sorted().forEach { path ->
                val base = File(root, path)
                base.walkTopDown().filter { it.isFile && !java.nio.file.Files.isSymbolicLink(it.toPath()) }
                    .map { "$path/${it.relativeTo(base).invariantSeparatorsPath}" to it }.sortedBy { it.first }
                    .forEach { (name, file) ->
                        digest.update(name.toByteArray())
                        digest.update(file.readBytes())
                    }
            }
            return digest.digest().joinToString("") { "%02x".format(it) }
        }

        fun loadConfiguration(file: File): Configuration {
            if (!file.isFile) return Configuration()
            val value = LENIENT.decodeFromString(Configuration.serializer(), file.readText())
            if (value.formatVersion != 1) throw Failure("Unsupported repository configuration")
            val ids = value.repositories.map { it.id }
            if (ids.toSet().size != ids.size || ids.any { runCatching { UUID.fromString(it) }.isFailure }) throw Failure("Invalid repository identity")
            return value
        }

        fun writeConfiguration(configuration: Configuration, file: File) = atomicWrite(file, PRETTY.encodeToString(Configuration.serializer(), configuration) + "\n")

        internal fun atomicWrite(file: File, text: String) {
            file.parentFile?.mkdirs()
            val staged = File(file.parentFile, ".${file.name}.${UUID.randomUUID()}.tmp")
            try {
                staged.writeText(text)
                java.nio.file.Files.move(staged.toPath(), file.toPath(), java.nio.file.StandardCopyOption.REPLACE_EXISTING, java.nio.file.StandardCopyOption.ATOMIC_MOVE)
            } finally {
                staged.delete()
            }
        }

        private val SKILL_NAME = Regex("^[a-z0-9]+(?:-[a-z0-9]+)*$")
    }
}

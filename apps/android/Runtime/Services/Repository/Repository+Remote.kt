package ai.openox.ox.runtime.services.repository

import ai.openox.ox.diagnostics.OxLog
import ai.openox.ox.runtime.services.repository.Repository.Failure
import ai.openox.ox.runtime.services.repository.Repository.InstalledRepository
import ai.openox.ox.runtime.services.repository.Repository.Provenance
import java.io.File
import java.net.URI
import java.text.Normalizer
import java.util.UUID
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import org.eclipse.jgit.api.Git
import org.eclipse.jgit.api.ResetCommand
import org.eclipse.jgit.api.errors.TransportException
import org.eclipse.jgit.lib.ObjectId
import org.eclipse.jgit.revwalk.RevWalk
import org.eclipse.jgit.transport.UsernamePasswordCredentialsProvider

internal fun Repository.setEnabled(repositoryID: String, enabled: Boolean) {
    if (isMounted(repositoryID)) {
        mounted.setEnabled(repositoryID, enabled)
        return
    }
    configuration = when {
        repositoryID == Repository.BUNDLED_ID -> configuration.copy(bundledEnabled = enabled)
        repositoryID == Repository.LOCAL_ID -> configuration.copy(localEnabled = enabled)
        configuration.repositories.any { it.id == repositoryID } ->
            configuration.copy(repositories = configuration.repositories.map { if (it.id == repositoryID) it.copy(isEnabled = enabled) else it })
        else -> throw Failure("Repository not found")
    }.also { next -> persist(next) }
    OxLog.info("repository.enabled", "id" to repositoryID, "enabled" to enabled)
}

internal fun Repository.setServiceEnabled(repositoryID: String, serviceID: String, enabled: Boolean) {
    val disabled = configuration.disabledServices[repositoryID].orEmpty().toMutableSet().apply { if (enabled) remove(serviceID) else add(serviceID) }
    val next = configuration.copy(disabledServices = if (disabled.isEmpty()) configuration.disabledServices - repositoryID else configuration.disabledServices + (repositoryID to disabled.sorted()))
    persist(next)
    configuration = next
    OxLog.info("repository.serviceEnabled", "repository" to repositoryID, "service" to serviceID, "enabled" to enabled)
}

internal suspend fun Repository.setResolution(serviceID: String, repositoryID: String): Boolean {
    val conflict = reload().conflicts.firstOrNull { it.serviceID == serviceID }
    if (conflict == null || conflict.candidates.none { it.repositoryID == repositoryID }) throw Failure("Choose an available service source from ox.repository.conflicts.")
    if (conflict.selectedRepositoryID == repositoryID) return false
    val next = configuration.copy(resolutions = configuration.resolutions + (serviceID to repositoryID))
    persist(next)
    configuration = next
    OxLog.info("repository.resolution", "service" to serviceID, "repository" to repositoryID)
    return true
}

/** Clones [origin] at HEAD or [commit] into a new snapshot, or replaces an existing one with the same origin, as iOS install. */
internal suspend fun Repository.install(origin: String, commit: String?, token: String?, saveToken: (id: String) -> Unit): String {
    validateOrigin(origin)
    if (commit != null && !isCommitHash(commit)) throw Failure("Use the full 40-character commit hash")
    configuration.repositories.firstOrNull { it.origin == origin }?.let { existing ->
        reinstall(existing, commit, token)
        saveToken(existing.id)
        return existing.id
    }
    val id = UUID.randomUUID().toString().lowercase()
    repositoriesRoot.mkdirs()
    repositoryStaging.mkdirs()
    val staging = File(repositoryStaging, "installing-$id")
    try {
        OxLog.info("repository.install", "origin" to redacted(origin), "id" to id, "commit" to (commit ?: "head"), "auth" to if (token == null) "none" else "token")
        val pkg = downloadSnapshot(origin, commit, staging, Provenance.Remote, token)
        val directoryName = availableDirectoryName(pkg.name, repositoriesRoot, configuration.repositories.mapNotNull { it.directoryName })
        publishSnapshot(File(repositoriesRoot, directoryName), staging, id, replacingExisting = false)
        val next = configuration.copy(repositories = configuration.repositories + InstalledRepository(id, origin, true, directoryName, commit))
        persist(next)
        configuration = next
        saveToken(id)
        return id
    } catch (error: Exception) {
        staging.deleteRecursively()
        throw Failure(errorMessage(error))
    }
}

private suspend fun Repository.reinstall(stored: InstalledRepository, commit: String?, token: String?) {
    repositoryStaging.mkdirs()
    val staging = File(repositoryStaging, "updating-${stored.id}")
    try {
        OxLog.info("repository.reinstall", "origin" to redacted(stored.origin), "id" to stored.id, "from" to (stored.commit ?: "head"), "to" to (commit ?: "head"))
        replaceSnapshot(stored.origin, commit, repositoryDirectory(stored.id), staging, stored.id, token)
        val next = configuration.copy(repositories = configuration.repositories.map { if (it.id == stored.id) it.copy(commit = commit) else it })
        persist(next)
        configuration = next
    } catch (error: Exception) {
        staging.deleteRecursively()
        throw Failure(errorMessage(error))
    }
}

internal suspend fun Repository.update(repositoryID: String, token: String?) {
    if (isMounted(repositoryID)) return
    val stored = configuration.repositories.firstOrNull { it.id == repositoryID } ?: throw Failure("Repository not found")
    repositoryStaging.mkdirs()
    val staging = File(repositoryStaging, "updating-$repositoryID")
    try {
        OxLog.info("repository.update", "origin" to redacted(stored.origin), "id" to repositoryID, "commit" to (stored.commit ?: "head"), "auth" to if (token == null) "none" else "token")
        replaceSnapshot(stored.origin, stored.commit, repositoryDirectory(repositoryID), staging, repositoryID, token)
    } catch (error: Exception) {
        staging.deleteRecursively()
        throw Failure(errorMessage(error))
    }
}

internal fun Repository.remove(repositoryID: String) {
    if (isMounted(repositoryID)) {
        mounted.disconnect(repositoryID)
        return
    }
    if (repositoryID == Repository.BUNDLED_ID || repositoryID == Repository.LOCAL_ID || configuration.repositories.none { it.id == repositoryID }) throw Failure("Repository not found")
    val next = configuration.copy(
        repositories = configuration.repositories.filterNot { it.id == repositoryID },
        resolutions = configuration.resolutions.filterValues { it != repositoryID },
        disabledServices = configuration.disabledServices - repositoryID,
    )
    persist(next)
    configuration = next
    OxLog.info("repository.remove", "id" to repositoryID)
}

internal suspend fun Repository.connectMountedRepository(path: String): String {
    val components = path.split('/')
    if (components.size < 2 || components[0] !in setOf("mounts", "files") || components.any { it.isEmpty() } || path.toByteArray().size > 2048) {
        throw Failure("Use mounts/<grant-id>[/repository-subfolder]")
    }
    val root = mountedRoot(components[1], components.drop(2))
    Repository.loadPackage(root, Provenance.Mounted)
    val record = mounted.connect(components[1], components.drop(2))
    OxLog.info("repository.mounted.connected", "id" to record.id, "grant" to components[1])
    return record.id
}

internal fun Repository.isMounted(id: String): Boolean = runCatching { mounted.records().any { it.id == id } }.getOrDefault(false)

private fun Repository.persist(next: Repository.Configuration) = Repository.writeConfiguration(next, configurationFile)

private suspend fun Repository.replaceSnapshot(origin: String, commit: String?, destination: File, staging: File, repositoryID: String, token: String?) {
    try {
        downloadSnapshot(origin, commit, staging, Provenance.Remote, token)
        publishSnapshot(destination, staging, repositoryID)
    } catch (error: Exception) {
        staging.deleteRecursively()
        throw error
    }
}

/** Clones with JGit (iOS uses libgit2), checks out [commit] when pinned, validates the package and removes .git. */
private suspend fun downloadSnapshot(origin: String, commit: String?, staging: File, provenance: Provenance, token: String?): Repository.Package = withContext(Dispatchers.IO) {
    staging.deleteRecursively()
    val clone = Git.cloneRepository().setURI(origin).setDirectory(staging).setCloneAllBranches(false)
    token?.let { clone.setCredentialsProvider(UsernamePasswordCredentialsProvider("x-access-token", it)) }
    val head = clone.call().use { git ->
        if (commit != null) {
            val id = ObjectId.fromString(commit)
            val found = runCatching { RevWalk(git.repository).use { it.parseCommit(id) } }.getOrNull()
                ?: throw Failure("Commit ${commit.take(8)} was not found in this repository")
            git.reset().setMode(ResetCommand.ResetType.HARD).setRef(found.name).call()
        }
        git.repository.resolve("HEAD")?.abbreviate(7)?.name() ?: throw Failure("Repository HEAD is not a commit")
    }
    val pkg = Repository.loadPackage(staging, provenance)
    File(staging, ".git").deleteRecursively()
    OxLog.info("repository.snapshot.downloaded", "provenance" to provenance.raw, "head" to head)
    pkg
}

private fun Repository.publishSnapshot(destination: File, staging: File, repositoryID: String, replacingExisting: Boolean = true) {
    val backup = File(staging.parentFile, "${Repository.BACKUP_PREFIX}$repositoryID")
    if (backup.exists()) throw Failure("A repository update needs recovery. Reopen Ox to recover its files before syncing again.")
    var movedExisting = false
    if (destination.exists()) {
        if (!replacingExisting) throw Failure("A folder already exists at Repositories/${destination.name}. Try connecting again.")
        if (!destination.renameTo(backup)) throw Failure("Could not stage the previous snapshot")
        movedExisting = true
    }
    if (!staging.renameTo(destination)) {
        if (movedExisting && !backup.renameTo(destination)) throw Failure("Repository snapshot publication failed and rollback failed")
        throw Failure("Could not publish the repository snapshot")
    }
    if (movedExisting && !backup.deleteRecursively()) OxLog.warning("repository.snapshot.backupCleanupFailed", "id" to repositoryID)
    OxLog.info("repository.snapshot.installed", "id" to repositoryID, "folder" to destination.name)
}

internal fun isCommitHash(value: String) = value.length == 40 && value.all { it in '0'..'9' || it in 'a'..'f' }

internal fun validateOrigin(origin: String) {
    val uri = runCatching { URI(origin) }.getOrNull()
    if (uri == null || uri.scheme != "https" || uri.host == null || uri.userInfo != null || uri.fragment != null) {
        throw Failure("Repository URL must use HTTPS without embedded credentials")
    }
}

private fun redacted(origin: String): String = runCatching {
    val uri = URI(origin)
    if (uri.userInfo == null) origin else URI(uri.scheme, null, uri.host, uri.port, uri.path, uri.query, null).toString()
}.getOrDefault("repository")

internal fun errorMessage(error: Throwable): String = when {
    error is TransportException && (error.message.orEmpty().contains("not authorized", true) || error.message.orEmpty().contains("Authentication", true)) ->
        "This repository requires an access token that can read its contents."
    else -> error.message ?: error.javaClass.simpleName
}

internal fun availableDirectoryName(name: String, root: File, reserved: List<String>): String {
    val cleaned = name.split(Regex("[\\p{Cntrl}/\\\\:<>\"|?*]")).filter { it.isNotEmpty() }.joinToString("-").trim().trim('.')
    var base = ""
    for (character in cleaned) {
        if ((base + character).toByteArray().size > 120) break
        base += character
    }
    base = base.trim().trim('.', '-').ifEmpty { "Repository" }
    val taken = (root.list().orEmpty().toList() + reserved + "Local").map { Normalizer.normalize(it, Normalizer.Form.NFC).lowercase() }.toSet()
    var candidate = base
    var suffix = 2
    while (Normalizer.normalize(candidate, Normalizer.Form.NFC).lowercase() in taken) candidate = "$base ${suffix++}"
    return candidate
}

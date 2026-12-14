package ai.openox.ox.runtime.services.repository

import ai.openox.ox.diagnostics.OxLog
import java.io.File
import java.util.UUID

/** Deletes a Local service's source and registration, rolling back on failure, as iOS deleteLocalService. */
internal fun Repository.deleteLocalService(id: String): Repository.ServiceKind {
    materializeLocalRepository()
    val original = Repository.loadPackage(localRoot, Repository.Provenance.Local)
    val service = original.services.firstOrNull { it.runtimeID == id } ?: throw Repository.Failure("No Local service exists for $id.")
    val serviceRoot = File(localRoot, service.path)
    if (!serviceRoot.exists()) throw Repository.Failure("Local source does not exist for $id.")
    repositoryStaging.mkdirs()
    val staging = File(repositoryStaging, "deleting-${UUID.randomUUID()}")
    val originalConfiguration = configuration
    try {
        if (!serviceRoot.renameTo(staging)) throw Repository.Failure("Could not stage the Local source for deletion")
        Repository.writePackage(original.copy(services = original.services - service), localRoot)
        Repository.loadPackage(localRoot, Repository.Provenance.Local)
        if (configuration.resolutions[id] == Repository.LOCAL_ID) {
            val next = configuration.copy(resolutions = configuration.resolutions - id)
            Repository.writeConfiguration(next, configurationFile)
            configuration = next
        }
        staging.deleteRecursively()
    } catch (error: Exception) {
        OxLog.error("repository.local.delete.failed", error, "id" to service.rawValue)
        configuration = originalConfiguration
        runCatching { saveConfiguration() }
        runCatching { Repository.writePackage(original, localRoot) }
        if (staging.exists()) runCatching { staging.renameTo(serviceRoot) }
        throw error
    }
    OxLog.info("repository.local.delete", "id" to id, "kind" to service.kind.raw)
    return service.kind
}

/** Installs a decoded .service package as a Local service, rolling back on failure, as iOS importLocalService. */
internal fun Repository.importLocalService(payload: ServicePackagePayload, replacing: Boolean) {
    materializeLocalRepository()
    if (!configuration.localEnabled) throw Repository.Failure("The Local repository is disabled.")
    val original = Repository.loadPackage(localRoot, Repository.Provenance.Local)
    val service = Repository.ServiceID.of(payload.kind, payload.domain)
    val existing = original.services.firstOrNull { it.runtimeID == payload.domain }
    if (existing != null && !replacing) throw Repository.Failure("A Local service already exists for ${payload.domain}.")
    if (existing != null && existing.kind != payload.kind) throw Repository.Failure("A different Local service already uses ${payload.domain}.")
    if (existing == null && replacing) throw Repository.Failure("There is no Local service to replace.")
    val destination = File(localRoot, service.path)
    if (existing == null && destination.exists()) throw Repository.Failure("Local source already exists for ${payload.domain}.")
    repositoryStaging.mkdirs()
    val staging = File(repositoryStaging, "importing-${UUID.randomUUID()}")
    val staged = File(staging, service.path)
    val backup = File(repositoryStaging, "replaced-${UUID.randomUUID()}")
    val originalConfiguration = configuration
    try {
        for (file in payload.files) {
            if (!file.path.startsWith(payload.sourcePrefix)) throw ServicePackageCodec.ServicePackageError("This service package has missing or invalid source files.")
            File(staging, file.path.removePrefix("services/")).apply { parentFile?.mkdirs() }.writeBytes(file.data)
        }
        Repository.validateService(service, staging)
        destination.parentFile?.mkdirs()
        if (existing != null && !destination.renameTo(backup)) throw Repository.Failure("Could not stage the Local source for replacement")
        if (!staged.renameTo(destination)) throw Repository.Failure("Could not save the Local source")
        if (existing == null) Repository.writePackage(original.copy(services = (original.services + service).sortedBy { it.rawValue }), localRoot)
        Repository.loadPackage(localRoot, Repository.Provenance.Local)
        configuration = configuration.copy(resolutions = configuration.resolutions + (payload.domain to Repository.LOCAL_ID))
        saveConfiguration()
        if (existing != null) backup.deleteRecursively()
        OxLog.info("Repository.import", "id" to service.rawValue, "files" to payload.files.size, "replaced" to (existing != null))
    } catch (error: Exception) {
        OxLog.error("Repository.import.failed", error, "id" to service.rawValue)
        configuration = originalConfiguration
        runCatching { saveConfiguration() }
        if (existing == null) runCatching { Repository.writePackage(original, localRoot) }
        if (backup.exists()) {
            destination.deleteRecursively()
            runCatching { backup.renameTo(destination) }
        } else if (existing == null) destination.deleteRecursively()
        throw error
    } finally { staging.deleteRecursively() }
}

/** Copies a skill into Local and registers it, failing if Local already has the name, as iOS saveSkill(createOnly: true). */
internal fun Repository.shareSkill(skill: ai.openox.ox.runtime.skills.Skill, resources: Map<String, String>) {
    materializeLocalRepository()
    if (!configuration.localEnabled) throw Repository.Failure("The Local repository is disabled. Enable it before sharing skills.")
    if (skill.name in ai.openox.ox.runtime.skills.SkillFiles.reservedNames) throw Repository.Failure("The name /${skill.name} is reserved for a bundled System skill.")
    val pkg = Repository.loadPackage(localRoot, Repository.Provenance.Local)
    val destination = File(localRoot, "skills/${skill.name}")
    if (skill.name in pkg.skills || destination.exists()) throw Repository.Failure("A skill named /${skill.name} already exists in Local.")
    try {
        destination.mkdirs()
        File(destination, ai.openox.ox.runtime.skills.SkillFiles.FILE_NAME).writeText(ai.openox.ox.runtime.skills.SkillFiles.serialize(skill))
        resources.forEach { (path, text) -> File(destination, path).apply { parentFile?.mkdirs() }.writeText(text) }
        Repository.writePackage(pkg.copy(skills = (pkg.skills + skill.name).sorted()), localRoot)
    } catch (error: Exception) {
        destination.deleteRecursively()
        throw error
    }
    OxLog.info("repository.skill.share", "name" to skill.name, "resources" to resources.size)
}

/** Writes a Local MCP connection and registers it, selecting Local for its domain, as iOS saveMCPService. */
internal fun Repository.saveMCPService(domain: String, manifest: kotlinx.serialization.json.JsonObject, creating: Boolean) {
    materializeLocalRepository()
    if (!configuration.localEnabled) throw Repository.Failure("The Local repository is disabled.")
    if (!Regex("^[a-z0-9]+(?:[.-][a-z0-9]+)*$").matches(domain)) throw Repository.Failure("Invalid MCP manifest.")
    val pkg = Repository.loadPackage(localRoot, Repository.Provenance.Local)
    val service = Repository.ServiceID.of(Repository.ServiceKind.Mcp, domain)
    val root = File(localRoot, service.path)
    val exists = pkg.services.any { it == service }
    if (exists == creating || (creating && root.exists())) throw Repository.Failure(if (creating) "A Local service already exists for $domain." else "No Local MCP service exists for $domain.")
    try {
        root.mkdirs()
        Repository.atomicWrite(File(root, "service.json"), MANIFEST_JSON.encodeToString(kotlinx.serialization.json.JsonObject.serializer(), kotlinx.serialization.json.JsonObject(manifest.toSortedMap())) + "\n")
        if (creating) Repository.writePackage(pkg.copy(services = (pkg.services + service).sortedBy { it.rawValue }), localRoot)
    } catch (error: Exception) {
        if (creating) root.deleteRecursively()
        throw error
    }
    if (creating) {
        val next = configuration.copy(resolutions = configuration.resolutions + (domain to Repository.LOCAL_ID))
        Repository.writeConfiguration(next, configurationFile)
        configuration = next
    }
    OxLog.info("repository.local.saveMCP", "id" to domain, "created" to creating)
}

private val MANIFEST_JSON = kotlinx.serialization.json.Json { prettyPrint = true }

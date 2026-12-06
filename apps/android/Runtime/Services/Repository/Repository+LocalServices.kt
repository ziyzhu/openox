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
        OxLog.error("repository.local.delete.failed", "id" to service.rawValue, "message" to error.message)
        configuration = originalConfiguration
        runCatching { saveConfiguration() }
        runCatching { Repository.writePackage(original, localRoot) }
        if (staging.exists()) runCatching { staging.renameTo(serviceRoot) }
        throw error
    }
    OxLog.info("repository.local.delete", "id" to id, "kind" to service.kind.raw)
    return service.kind
}

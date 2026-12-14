package ai.openox.ox.runtime.services

import ai.openox.ox.runtime.services.repository.Repository
import ai.openox.ox.runtime.services.repository.ServicePackageCodec
import ai.openox.ox.runtime.services.repository.ServicePackagePayload
import ai.openox.ox.runtime.services.repository.deleteLocalService
import ai.openox.ox.runtime.services.repository.importLocalService
import kotlinx.coroutines.sync.withLock
import ai.openox.ox.runtime.vm.OxFunctionError
import java.io.File
import java.util.concurrent.ConcurrentHashMap
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull

class Services(
    internal val repository: Repository,
    internal val locale: () -> String? = { null },
    internal val preferencesFile: File? = null,
    internal val validator: () -> String,
) {
    @Volatile
    internal var preferences: ServicePreferences = ServicePreferences()

    init {
        reloadProfileConfiguration()
    }

    @Synchronized
    fun replacePreferences(next: ServicePreferences) {
        val file = preferencesFile ?: throw IllegalStateException("No Profile is open")
        if (ServicePreferences.load(file) != preferences) throw IllegalStateException("service preferences changed externally")
        next.save(file)
        preferences = next
    }

    @Synchronized
    fun rename(domain: String, name: String) {
        val file = preferencesFile ?: throw IllegalStateException("No Profile is open")
        if (ServicePreferences.load(file) != preferences) throw IllegalStateException("service preferences changed externally")
        val next = preferences.copy(names = preferences.names + (domain to name))
        next.save(file)
        preferences = next
    }

    suspend fun deleteLocal(domain: String): Repository.ServiceKind = repository.lock.withLock { repository.deleteLocalService(domain) }

    /** Validates and installs a .service package as a Local service, then reloads, as iOS ServiceManager.importServicePackage. */
    suspend fun importServicePackage(payload: ServicePackagePayload, replacing: Boolean) {
        val source = payload.files.firstOrNull { it.path == payload.sourcePrefix + ACTIONS }?.data?.toString(Charsets.UTF_8)
            ?: throw ServicePackageCodec.ServicePackageError("This service package has missing or invalid source files.")
        val problems = check(payload.manifest, source)
        if (problems.isNotEmpty()) throw Repository.Failure(problems.joinToString("; "))
        repository.lock.withLock { repository.importLocalService(payload, replacing) }
        repository.monoRepository()
    }

    val repositoryCatalog: Repository get() = repository

    internal val verdicts = ConcurrentHashMap<String, List<String>>()

    /** Web services selected across enabled repositories, one per domain after conflicts and resolutions, as iOS ServiceManager. */
    suspend fun entries(): List<ServiceEntry> = withContext(Dispatchers.IO) {
        repository.monoRepository().active.filterValues { it.kind == Repository.ServiceKind.Web }.map { (domain, source) ->
            entry(source.root, source.repositoryID, domain, validate = source.provenance != Repository.Provenance.Bundled, provenance = source.provenance.raw)
        }.sortedBy { it.domain }
    }

    suspend fun resolve(reference: String): ServiceDefinition {
        val wanted = reference.trim().removePrefix("web:").let { text -> text.toHttpUrlOrNull()?.host ?: text.substringBefore('/').lowercase() }
        val entries = entries()
        val exact = entries.filter { it.domain == wanted }
        val candidates = exact.ifEmpty { entries.filter { wanted.endsWith(".${it.domain}") || wanted == "www.${it.domain}" || it.domain == "www.$wanted" } }
        val chosen = candidates.firstOrNull { it.definition != null } ?: candidates.firstOrNull()
            ?: throw OxFunctionError("service_not_found", "No service is defined for $wanted. Missing coverage means build it: read skills/evolve/SKILL.md")
        return chosen.definition ?: throw OxFunctionError("invalid_service", "${chosen.manifestPath} is invalid: ${chosen.error}")
    }

    internal companion object {
        const val MANIFEST = "service.json"
        const val ACTIONS = "actions.js"
        const val MAX_SOURCE_CHARS = 1_000_000
        val SAFE_DOMAIN = Regex("""[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+""")
    }
}

package ai.openox.ox.runtime.services

import ai.openox.ox.diagnostics.OxLog
import ai.openox.ox.runtime.RuntimeProtocols
import ai.openox.ox.runtime.repository
import kotlinx.serialization.json.intOrNull
import ai.openox.ox.runtime.services.repository.Repository
import ai.openox.ox.runtime.services.repository.deleteLocalService
import kotlinx.coroutines.sync.withLock
import ai.openox.ox.runtime.vm.JavaScript
import ai.openox.ox.runtime.vm.OxFunctionError
import com.dokar.quickjs.binding.function
import java.io.File
import java.util.concurrent.ConcurrentHashMap
import kotlin.time.Duration.Companion.seconds
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.put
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

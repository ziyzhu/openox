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
    private val repository: Repository,
    private val locale: () -> String? = { null },
    private val preferencesFile: File? = null,
    private val validator: () -> String,
) {
    @Volatile
    private var preferences: ServicePreferences = preferencesFile?.let { runCatching { ServicePreferences.load(it) }.getOrNull() } ?: ServicePreferences()

    /** Sets a Local display name for [domain], refusing to overwrite external edits, as iOS ServiceManager.renameService. */
    @Synchronized
    /** Replaces every saved service name from app/services.json, as iOS ServiceManager.replaceServicePreferences. */
    fun replacePreferences(next: ServicePreferences) {
        val file = preferencesFile ?: throw IllegalStateException("No Profile is open")
        if (ServicePreferences.load(file) != preferences) throw IllegalStateException("service preferences changed externally")
        next.save(file)
        preferences = next
    }

    fun rename(domain: String, name: String) {
        val file = preferencesFile ?: throw IllegalStateException("No Profile is open")
        if (ServicePreferences.load(file) != preferences) throw IllegalStateException("service preferences changed externally")
        val next = preferences.copy(names = preferences.names + (domain to name))
        next.save(file)
        preferences = next
    }

    suspend fun deleteLocal(domain: String): Repository.ServiceKind = repository.lock.withLock { repository.deleteLocalService(domain) }

    val repositoryCatalog: Repository get() = repository

    private val verdicts = ConcurrentHashMap<String, List<String>>()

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

    suspend fun validate(domain: String): JsonObject = withContext(Dispatchers.IO) {
        val clean = domain.trim().removePrefix("web:").lowercase()
        val local = repository.localRoot
        val directory = File(File(local, "web"), clean)
        if (!SAFE_DOMAIN.matches(clean) || !File(directory, MANIFEST).isFile) throw OxFunctionError("service_not_found", "No Local draft exists at repositories/local/web/$clean/service.json")
        val entry = entry(directory, Repository.LOCAL_ID, clean, validate = true)
        entry.error?.let { throw OxFunctionError("invalid_service", it) }
        if (clean !in registered(local)) throw OxFunctionError("invalid_service", "Register \"web:$clean\" in repositories/local/repository.json so the service can be selected")
        buildJsonObject {
            put("domain", clean)
            put("valid", true)
        }
    }

    private fun registered(root: File): List<String> {
        val listed = runCatching { Json.parseToJsonElement(File(root, "repository.json").readText()) }.getOrNull() as? JsonObject
        val version = (listed?.get("version") as? JsonPrimitive)?.intOrNull
        if (listed != null && version !in RuntimeProtocols.repository) {
            OxLog.warning("services.repository.unsupported", "root" to root.name, "message" to RuntimeProtocols.unsupported("repository.json", version ?: "missing", RuntimeProtocols.repository))
            return emptyList()
        }
        return (listed?.get("services") as? JsonArray).orEmpty().mapNotNull { (it as? JsonPrimitive)?.contentOrNull }
            .filter { it.startsWith("web:") }.map { it.removePrefix("web:") }.filter { SAFE_DOMAIN.matches(it) }.distinct()
    }

    private suspend fun entry(directory: File, repository: String, domain: String, validate: Boolean, provenance: String = "local"): ServiceEntry {
        val path = "repositories/$repository/web/$domain/$MANIFEST"
        val manifest = runCatching { Json.parseToJsonElement(File(directory, MANIFEST).readText()) }.getOrNull() as? JsonObject
            ?: return ServiceEntry(domain, repository, null, path, "service.json is missing or is not a JSON object")
        val source = runCatching { File(directory, ACTIONS).readText() }.getOrNull() ?: return ServiceEntry(domain, repository, null, path, "actions.js is missing")
        if (source.length > MAX_SOURCE_CHARS) return ServiceEntry(domain, repository, null, path, "actions.js exceeds $MAX_SOURCE_CHARS characters")
        val definition = ServiceDefinition(domain, ServiceManifest.localized(manifest, locale()).let { localized -> preferences.names[domain]?.let { JsonObject(localized + ("name" to JsonPrimitive(it))) } ?: localized }, source, repository, provenance)
        val problems = if (validate) verdicts.getOrPut("${manifest.hashCode()}:${definition.revision}") { check(manifest, source) } else emptyList()
        val mismatch = manifest.string("domain")?.takeIf { it != domain }?.let { "manifest domain $it does not match its directory $domain" }
        val error = (listOfNotNull(mismatch) + problems).joinToString("; ").ifEmpty { null }
        return ServiceEntry(domain, repository, definition.takeIf { error == null }, path, error)
    }

    internal suspend fun check(manifest: JsonObject, source: String): List<String> = try {
        JavaScript.run("ox-validate-js", 20.seconds, MEMORY_BYTES) { engine ->
            engine.function("__oxManifest") { manifest.toString() }
            engine.function("__oxSource") { source }
            engine.evaluate<Any?>(validator(), "ox-trusted://service-validation.js")
            Json.parseToJsonElement(engine.evaluate<String>(CHECK, "ox-trusted://validate.js")).jsonArray.mapNotNull { (it as? JsonPrimitive)?.contentOrNull }
        }
    } catch (error: kotlinx.coroutines.CancellationException) {
        throw error
    } catch (error: Exception) {
        OxLog.warning("services.validation.failed", "message" to error.message?.lineSequence()?.firstOrNull())
        listOf("validation could not run: ${error.message?.lineSequence()?.firstOrNull()}")
    }

    private companion object {
        const val MANIFEST = "service.json"
        const val ACTIONS = "actions.js"
        const val MAX_SOURCE_CHARS = 1_000_000
        const val MEMORY_BYTES = 128L * 1024 * 1024
        val SAFE_DOMAIN = Regex("""[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+""")

        val CHECK = """
            (() => {
              const manifest = JSON.parse(__oxManifest());
              const problems = [];
              const collect = run => {
                try { problems.push(...run()); } catch (error) { problems.push(String(error && error.message || error)); }
              };
              collect(() => OxServiceValidation.validateManifest(manifest));
              if (!problems.length) collect(() => OxServiceValidation.inspectInstaller(__oxSource(), manifest));
              return JSON.stringify(problems);
            })()
        """.trimIndent()
    }
}

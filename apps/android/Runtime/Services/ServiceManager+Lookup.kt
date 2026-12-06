package ai.openox.ox.runtime.services

import ai.openox.ox.runtime.credentials.ProviderKeys
import ai.openox.ox.runtime.services.api.APIService
import ai.openox.ox.runtime.services.api.APIServiceAuth
import ai.openox.ox.runtime.services.api.APIServiceAuthorization
import ai.openox.ox.runtime.services.api.APIServiceCredential
import ai.openox.ox.runtime.services.repository.Repository
import ai.openox.ox.runtime.vm.OxFunctionError
import java.io.File
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.add
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonArray
import kotlinx.serialization.json.putJsonObject
import okhttp3.OkHttpClient

/** `api:` services selected from the Profile's repositories, with inspection and credential setup, as iOS ServiceManager's API paths. */
class ApiServices(
    private val repository: Repository,
    private val keys: ProviderKeys,
    private val http: OkHttpClient,
    private val names: () -> Map<String, String>,
    /** Presents the app-only credential form for [service] and returns secret and optional username, or null when cancelled. */
    private val credential: suspend (conversation: Int, service: APIService, needsUsername: Boolean) -> Pair<String, String?>?,
    /** The shared service validator's problems for a manifest and its actions.js. */
    private val validate: suspend (manifest: JsonObject, source: String) -> List<String> = { _, _ -> emptyList() },
) {
    private val verdicts = java.util.concurrent.ConcurrentHashMap<Int, List<String>>()
    suspend fun services(): List<APIService> = repository.monoRepository().active.filterValues { it.kind == Repository.ServiceKind.Api }.mapNotNull { (domain, source) ->
        runCatching {
            val manifest = Json.parseToJsonElement(File(source.root, "service.json").readText()) as JsonObject
            val actions = File(source.root, "actions.js").readText()
            val problems = if (source.provenance == Repository.Provenance.Bundled) emptyList() else verdicts.getOrPut((manifest.toString() + actions).hashCode()) { validate(manifest, actions) }
            if (problems.isNotEmpty()) {
                ai.openox.ox.diagnostics.OxLog.warning("apiService.invalid", "domain" to domain, "problems" to problems.joinToString("; ").take(300))
                null
            } else APIService(domain, manifest, actions, APIServiceAuthorization(manifest, source.repositoryID, domain, keys), http)
        }.getOrNull()
    }.sortedBy { it.domain }

    suspend fun find(domain: String): APIService? = services().firstOrNull { it.domain == domain.removePrefix("api:").lowercase() }

    fun name(service: APIService) = names()[service.domain] ?: (service.manifest["name"] as? JsonPrimitive)?.contentOrNull ?: service.domain

    fun summary(service: APIService, attached: Boolean) = buildJsonObject {
        put("domain", service.domain)
        put("name", name(service))
        (service.manifest["description"] as? JsonPrimitive)?.contentOrNull?.let { put("description", it) }
        put("kind", "api")
        put("login", if (!service.authorization.auth.requiresCredentials) "notRequired" else if (service.authorization.isConfigured) "signedIn" else "signedOut")
        put("attached", attached)
        put("manifestPath", "repositories/local/api/${service.domain}/service.json")
    }

    fun inspect(service: APIService, attached: Boolean, cursor: String?): JsonObject {
        val actions = service.actions.sortedBy { (it["id"] as? JsonPrimitive)?.contentOrNull }
        val start = if (cursor == null) 0 else actions.indexOfFirst { "api:${service.domain}:${(it["id"] as? JsonPrimitive)?.contentOrNull}" == cursor }.also {
            if (it < 0) throw OxFunctionError("invalid_argument", "Invalid or stale service inspection cursor. Inspect the same service without cursor to restart pagination.")
        } + 1
        val page = actions.drop(start).take(PAGE)
        return buildJsonObject {
            put("service", summary(service, attached))
            putJsonArray("standardActions") {
                add("credentialStatus")
                add("configureCredentials")
            }
            putJsonObject("actions") {
                page.forEach { action ->
                    put((action["id"] as? JsonPrimitive)?.contentOrNull.orEmpty(), buildJsonObject {
                        (action["description"] ?: action["label"])?.let { put("description", it) }
                        put("requireAuth", action["requireAuth"] ?: JsonPrimitive(false))
                        if ((action["requireApproval"] as? JsonPrimitive)?.content == "true") put("requireApproval", true)
                        action["inputSchema"]?.let { put("inputSchema", it) }
                        action["outputSchema"]?.let { put("outputSchema", it) }
                    })
                }
            }
            putJsonArray("secrets") {}
            if (start + page.size < actions.size) page.lastOrNull()?.let { put("nextCursor", "api:${service.domain}:${(it["id"] as? JsonPrimitive)?.contentOrNull}") }
        }
    }

    /** credentialStatus and configureCredentials, as iOS invokeStandardServiceAction for API services. */
    suspend fun standard(conversation: Int, service: APIService, actionId: String, approve: suspend () -> Unit): JsonObject {
        val auth = service.authorization
        if (actionId == "credentialStatus") return buildJsonObject {
            put("state", if (!auth.auth.requiresCredentials) "notRequired" else if (auth.isConfigured) "configured" else "notConfigured")
        }
        approve()
        if (!auth.auth.requiresCredentials) return buildJsonObject {
            put("completed", true)
            put("completion", "notRequired")
            put("state", "notRequired")
        }
        if (auth.auth is APIServiceAuth.OAuth) throw OxFunctionError("unavailable", "OAuth API services are not available on this device yet.")
        val (secret, username) = credential(conversation, service, auth.auth == APIServiceAuth.Basic)
            ?: throw OxFunctionError("handoff_incomplete", "Credential setup did not finish. Tell the user setup was not completed. Do not reopen it automatically.")
        auth.save(APIServiceCredential(binding = auth.binding, secret = secret, username = username))
        return buildJsonObject {
            put("completed", true)
            put("completion", "configured")
            put("state", "configured")
        }
    }

    private companion object {
        const val PAGE = 10
    }
}

package ai.openox.ox.runtime.conversations

import ai.openox.ox.diagnostics.OxLog
import ai.openox.ox.runtime.services.Service
import ai.openox.ox.runtime.services.ServiceTools
import ai.openox.ox.runtime.services.allServices
import ai.openox.ox.runtime.services.debugFrame
import ai.openox.ox.runtime.services.invokeFrameAction
import ai.openox.ox.runtime.services.loginState
import ai.openox.ox.runtime.services.web.WebConversation
import ai.openox.ox.runtime.services.web.present
import ai.openox.ox.runtime.vm.OxFunctionError
import androidx.core.content.edit
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

class ConversationServiceAttachments internal constructor(
    private val serviceManager: ServiceTools,
    private val id: Int,
    private val resumeAgent: suspend (JsonElement, SystemEvent) -> Unit,
) {
    sealed interface SystemEvent {
        data class ServiceLogin(val domain: String) : SystemEvent
        data object BackgroundInterrupted : SystemEvent

        val logLabel: String
            get() = when (this) {
                is ServiceLogin -> "serviceLogin:$domain"
                BackgroundInterrupted -> "backgroundInterrupted"
            }
    }

    private val current = MutableStateFlow<List<Service>>(emptyList())
    val services: StateFlow<List<Service>> = current
    private val loadedDomains = linkedSetOf<String>()
    private val canonical = mutableMapOf<String, Service>()
    val domains: List<String>
        get() = serviceManager.preferences.getStringSet(serviceManager.key(id), emptySet()).orEmpty().toList()
    val loadedServices: List<Service> get() = loadedDomains.sorted().mapNotNull(canonical::get)

    suspend fun restore(stored: List<String>) {
        val unique = stored.distinct()
        if (unique.size != stored.size) OxLog.warning("Conversation.restore deduplicated-services", "id" to id, "stored" to stored.size, "unique" to unique.size)
        persist(unique)
        resolve()
    }

    fun service(domain: String): Service? = current.value.firstOrNull { it.domain == domain }

    suspend fun resolveService(domain: String): Service {
        val candidate = serviceManager.allServices().firstOrNull { it.domain == domain || it.domain == domain.removePrefix("web:") }
            ?: throw OxFunctionError("service_not_found", "No service is defined for $domain")
        val previous = canonical[candidate.domain]
        val selected = if (previous != null && fingerprint(previous) == fingerprint(candidate) && previous.loginState == candidate.loginState) previous else candidate
        canonical[selected.domain] = selected
        loadedDomains += selected.domain
        if (current.value.any { it.domain == selected.domain }) replace(current.value.map { if (it.domain == selected.domain) selected else it })
        OxLog.info("Conversation.service resolved", "id" to id, "domain" to selected.domain, "source" to (selected.implementation as? Service.Implementation.Web)?.definition?.revision)
        return selected
    }

    suspend fun target(name: String, label: String): Pair<Service, String> {
        val parts = name.split(':', limit = 3)
        if (parts.size != 3 || parts[0] !in setOf("web", "api", "ios", "mcp")) {
            throw OxFunctionError("invalid_argument", "$label: use a qualified web:<domain>:<action>, api:<service>:<action>, ios:<app>:<action>, or mcp:<server>:<action> name.")
        }
        if (parts[1].isEmpty() || parts[2].isEmpty()) throw OxFunctionError("invalid_argument", "$label: service and action must be non-empty")
        val service = resolveService(if (parts[0] == "ios") "ios:${parts[1]}" else parts[1])
        val kind = when (service.implementation) {
            is Service.Implementation.Web -> "web"
            is Service.Implementation.Api -> "api"
            is Service.Implementation.IOS -> "ios"
            is Service.Implementation.Mcp -> "mcp"
        }
        if (kind != parts[0]) throw OxFunctionError("unknown_action", "unknown action \"$name\"")
        return service to parts[2]
    }

    suspend fun set(supplied: List<String>) {
        val normalized = supplied.distinct()
        if (normalized.size != supplied.size) OxLog.warning("Conversation.setAttachedServices deduplicated", "id" to id, "supplied" to supplied.size, "unique" to normalized.size)
        val all = serviceManager.allServices().associateBy { it.domain }
        val chosen = normalized.mapNotNull(all::get)
        val unavailable = normalized.filter { it !in all }
        if (unavailable.isNotEmpty()) OxLog.warning("Conversation.attachServiceDomains", "id" to id, "unavailable" to unavailable.joinToString(","))
        persist(chosen.map { it.domain })
        replace(chosen)
    }

    fun attach(domain: String): Boolean {
        if (domain in domains) return false
        persist(domains + domain)
        OxLog.info("Conversation.attachServiceDomains", "id" to id, "resolved" to domain.takeIf { it in canonical }, "deferred" to domain.takeUnless { it in canonical })
        return true
    }

    suspend fun attach(domains: List<String>): Boolean {
        val known = serviceManager.allServices().map { it.domain }.toSet()
        val requested = domains.distinct().filter { it !in this.domains }
        val unavailable = requested.filter { it !in known }
        if (unavailable.isNotEmpty()) OxLog.warning("Conversation.attachServiceDomains", "id" to id, "unavailable" to unavailable.joinToString(","))
        val added = requested.filter { it in known }
        if (added.isEmpty()) {
            resolve()
            return false
        }
        persist(this.domains + added)
        resolve()
        OxLog.info("Conversation.attachServiceDomains", "id" to id, "resolved" to added.joinToString(","), "deferred" to "")
        return true
    }

    suspend fun attach(service: Service): Boolean {
        val added = attach(service.domain)
        if (added) replace(current.value + service)
        return added
    }

    suspend fun detach(domain: String) {
        persist(domains.filter { it != domain })
        replace(current.value.filter { it.domain != domain })
        OxLog.info("Conversation.detachService", "id" to id, "domain" to domain)
    }

    suspend fun resolve(): List<Service> {
        val all = serviceManager.allServices().associateBy { it.domain }
        val unavailable = canonical.keys - all.keys
        unavailable.forEach(canonical::remove)
        val replacement = domains.mapNotNull { domain ->
            all[domain]?.let { candidate -> canonical[domain]?.takeIf { fingerprint(it) == fingerprint(candidate) && it.loginState == candidate.loginState } ?: candidate }
        }
        replace(replacement, unavailable)
        return current.value
    }

    private fun persist(domains: List<String>) {
        serviceManager.preferences.edit { putStringSet(serviceManager.key(id), domains.toSet()) }
    }

    private suspend fun replace(replacement: List<Service>, unavailable: Set<String> = emptySet()) {
        val unique = replacement.associateBy { it.domain }.values.toList()
        val removed = current.value.filter { old -> unique.none { it === old } && (old.domain in unavailable || unique.any { it.domain == old.domain && fingerprint(it) != fingerprint(old) }) }
        removed.forEach { old ->
            serviceManager.webConversations.close(WebConversation.Owner.Conversation(id), old.domain)
            serviceManager.trusted[id]?.remove(old.domain)
        }
        unique.forEach { canonical[it.domain] = it; loadedDomains += it.domain }
        if (current.value.size == unique.size && current.value.zip(unique).all { it.first === it.second }) return
        current.value = unique
        OxLog.info("Conversation.setAttachedServices", "id" to id, "attached" to unique.joinToString(",") { it.domain })
    }

    suspend fun login(domain: String, resumeAgent: Boolean): JsonElement? {
        val service = service(domain) ?: resolve().firstOrNull { it.domain == domain } ?: return null.also {
            OxLog.error("Conversation.loginService no service", "domain" to domain)
        }
        OxLog.info("Conversation.loginService start", "id" to id, "domain" to domain, "auth" to service.loginState.raw, "resumeAgent" to resumeAgent)
        val result = try {
            when (val implementation = service.implementation) {
                is Service.Implementation.Api -> serviceManager.apis!!.standard(id, implementation.service, "configureCredentials") {}
                is Service.Implementation.IOS -> serviceManager.natives!!.standard(implementation.service, "requestPermission")
                is Service.Implementation.Mcp -> serviceManager.mcp!!.standard(implementation.definition, "authorize") {}
                is Service.Implementation.Web -> {
                    val definition = implementation.definition
                    val frame = serviceManager.debugFrame(id, definition, null)
                    serviceManager.invokeFrameAction(id, definition, "login", frame.id, JsonObject(emptyMap()), null) { _, _ -> true }
                    serviceManager.pages.present(id, serviceManager.debugPages[definition.domain] ?: error("The login page is unavailable"))
                    buildJsonObject { put("login", serviceManager.loginState(id, domain)) }
                }
            }
        } catch (error: CancellationException) {
            throw error
        } catch (error: Exception) {
            OxLog.error("Conversation.loginService failed", error, "id" to id, "domain" to domain)
            null
        }
        val refreshed = resolveService(domain)
        val ok = when (refreshed.implementation) {
            is Service.Implementation.Web -> Service.LoginState.of(serviceManager.loginState(id, domain)).isAuthenticated
            else -> refreshed.loginState.isAuthenticated
        }
        OxLog.info("Conversation.loginService done", "id" to id, "domain" to domain, "ok" to ok, "auth" to refreshed.loginState.raw)
        if (ok && resumeAgent) resumeAgent(buildJsonObject { put("type", "serviceLogin"); put("domain", domain); put("authorized", refreshed.implementation !is Service.Implementation.Web) }, SystemEvent.ServiceLogin(domain))
        return result.takeIf { ok }
    }

    private fun fingerprint(service: Service): String = when (val implementation = service.implementation) {
        is Service.Implementation.Web -> implementation.definition.revision + implementation.definition.manifest.toString()
        is Service.Implementation.Api -> implementation.service.sourceVersion + implementation.service.manifest.toString()
        is Service.Implementation.IOS -> implementation.service.manifest.toString()
        is Service.Implementation.Mcp -> implementation.definition.toString()
    }
}

internal suspend fun ServiceTools.attachServiceIfNeeded(conversation: Int, domain: String) {
    val attachments = attachments(conversation)
    if (attachments.attach(domain)) attachments.resolve()
}

internal suspend fun ai.openox.ox.runtime.LocalHost.loginService(id: String, domain: String) = kotlinx.coroutines.withContext(serial) {
    val session = number(id)?.let(sessions::get) ?: return@withContext
    catalog.await()
    services.attachments(session.number).login(domain, resumeAgent = true)
    Unit
}

internal suspend fun ai.openox.ox.runtime.LocalHost.enqueueSystemEvent(conversation: Int, event: JsonElement, source: ConversationServiceAttachments.SystemEvent) {
    val target = sessions[conversation] ?: error("Conversation is unavailable")
    val note = ai.openox.ox.runtime.agent.ModelPromptRenderer.render(ai.openox.ox.runtime.agent.ModelPromptRenderer.Method.RuntimeEvent, event)
    OxLog.info("Conversation.enqueueSystemEvent", "id" to identifier(conversation), "source" to source.logLabel, "queueDepth" to target.queue.count)
    if (target.running) target.queue.append(ConversationSubmissionQueue.Submission(SubmissionID(), note, emptyList()))
    else start(target, note)
}

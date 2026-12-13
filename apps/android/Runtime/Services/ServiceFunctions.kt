package ai.openox.ox.runtime.services

import ai.openox.ox.diagnostics.OxLog
import ai.openox.ox.runtime.services.mcp.McpServices
import ai.openox.ox.runtime.services.web.browserCall
import ai.openox.ox.runtime.services.web.BrowserPages
import ai.openox.ox.runtime.vm.ExecutionBudget
import ai.openox.ox.runtime.vm.Actions
import ai.openox.ox.runtime.vm.OxFunctionError
import android.content.SharedPreferences
import androidx.core.content.edit
import java.util.concurrent.ConcurrentHashMap
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject

fun interface Approver {
    /** Applies the Action's policy; [prompt] null uses the iOS title and disclosure for [action]. */
    suspend fun allows(conversation: Int, action: String, prompt: String?, defaultPolicy: ActionPolicy?, args: JsonElement?): Boolean
}

class ServiceTools(
    internal val pages: BrowserPages,
    internal val services: Services,
    internal val preferences: SharedPreferences,
    internal val runtime: () -> String,
    internal val approver: Approver,
    /** Saves export bytes as a named conversation file and returns its path, or sends them to the model when filename is null. */
    internal val exportFile: suspend (conversation: Int, filename: String?, mimeType: String, bytes: ByteArray) -> String? = { _, _, _, _ -> null },
    internal val scratch: (conversation: Int) -> java.io.File = { java.io.File(System.getProperty("java.io.tmpdir") ?: "/tmp") },
    internal val mcp: McpServices? = null,
    internal val apis: ApiServices? = null,
    internal val natives: ai.openox.ox.runtime.services.native.NativeServiceOperations? = null,
    /** Reads a Profile or granted-folder file for MCP file inputs. */
    internal val readFile: suspend (conversation: Int, path: String) -> ByteArray = { _, _ -> throw OxFunctionError("unavailable", "File transfers are not available") },
    /** Saves MCP result files in the conversation folder, returning their paths. */
    internal val saveFiles: suspend (conversation: Int, files: List<ai.openox.ox.runtime.services.mcp.RemoteMCPFile>) -> List<String> = { _, _ -> emptyList() },
) {
    internal val trusted = ConcurrentHashMap<Int, MutableSet<String>>()
    internal val webConversations = ai.openox.ox.runtime.services.web.WebConversation.WebConversations()
    internal val debugPages = ConcurrentHashMap<String, String>()
    internal val searchIndex = ai.openox.ox.runtime.services.repository.ServiceSearchIndex()
    internal val access = ai.openox.ox.runtime.services.web.ServiceAccess()

    suspend fun resolveExisting(domain: String): ServiceDefinition = services.resolve(domain).also {
        if (it.domain != domain.removePrefix("web:")) throw OxFunctionError("service_not_found", "No service is defined for $domain")
    }

    fun attached(conversation: Int): Set<String> = preferences.getStringSet(key(conversation), emptySet()).orEmpty()

    suspend fun attachedMcp(conversation: Int): List<McpServices.Definition> {
        val domains = attached(conversation)
        return if (domains.isEmpty()) emptyList() else mcp?.definitions().orEmpty().filter { it.domain in domains }
    }

    suspend fun attachedServices(conversation: Int): List<ServiceDefinition> {
        val domains = attached(conversation)
        return if (domains.isEmpty()) emptyList() else services.entries().mapNotNull { it.definition }.filter { it.domain in domains }
    }

    suspend fun catalog(): List<ServiceDefinition> = services.entries().mapNotNull { it.definition }

    suspend fun assign(conversation: Int, domains: List<String>): Set<String> {
        val known = catalog().map { it.domain }.toSet()
        val chosen = domains.filter { it in known }.toSet()
        preferences.edit { putStringSet(key(conversation), chosen) }
        OxLog.info("services.assigned", "conversation" to conversation, "count" to chosen.size)
        return chosen
    }

    suspend fun forget(conversation: Int) {
        webConversations.close(ai.openox.ox.runtime.services.web.WebConversation.Owner.Conversation(conversation))
        trusted.remove(conversation)
        preferences.edit { remove(key(conversation)) }
        pages.release(conversation)
    }

    suspend fun call(conversation: Int, name: String, arguments: JsonObject, budget: ExecutionBudget): JsonElement? = when {
        name.startsWith("${Actions.BROWSER_NAMESPACE}.") -> browserCall(conversation, name, arguments, budget)
        else -> serviceCall(conversation, name, arguments, budget)
    }

    private suspend fun serviceCall(conversation: Int, name: String, arguments: JsonObject, budget: ExecutionBudget): JsonElement? = when (name) {
        "ox.service.list" -> listServices(conversation, arguments.string("kind"))
        "ox.service.inspect" -> inspectService(conversation, arguments.required("domain"), arguments.string("cursor"))
        "ox.service.validate" -> services.validateService(arguments.required("domain"))
        "ox.service.update" -> updateService(conversation, arguments)
        "ox.service.delete" -> deleteService(conversation, arguments.required("domain"))
        "ox.service.create" -> createService(conversation, arguments)
        "ox.service.attach" -> attachService(conversation, arguments.required("domain"))
        "ox.service.detach" -> detachService(conversation, arguments.required("domain"))
        "ox.service.listAttached" -> listAttachedServices(conversation)
        "ox.service.invoke" -> budget.exempt { invokeAction(conversation, arguments) }
        else -> null
    }

    internal fun setAttached(conversation: Int, domains: Set<String>) = preferences.edit { putStringSet(key(conversation), domains) }

    private fun key(conversation: Int) = "services.$conversation"

    internal fun JsonObject.required(key: String): String =
        string(key)?.takeIf { it.isNotBlank() } ?: throw OxFunctionError("invalid_argument", "Provide $key")

    internal companion object {
        val INIT_DOMAIN = Regex("^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$")
        const val PAGE_LIMIT = 8
        const val INSPECT_PAGE = 10
        const val DEFAULT_WAIT_MS = 15_000L
        const val MAX_WAIT_MS = 120_000L
        const val ACTION_MS = 120_000L
    }
}

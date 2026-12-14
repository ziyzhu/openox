package ai.openox.ox.runtime.rpc

import ai.openox.ox.BuildConfig
import ai.openox.ox.android.remote.HostError
import ai.openox.ox.diagnostics.LogContext
import ai.openox.ox.diagnostics.LogPrivacy
import ai.openox.ox.diagnostics.LogRequest
import ai.openox.ox.diagnostics.OxLog
import ai.openox.ox.platform.Device
import ai.openox.ox.runtime.LocalHost
import ai.openox.ox.runtime.RuntimeProtocols
import ai.openox.ox.runtime.repository
import ai.openox.ox.runtime.rpc.ProfileProtocol.Method
import kotlinx.coroutines.CancellationException
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.add
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonArray
import kotlinx.serialization.json.putJsonObject

object ProfileRPC {
    fun description(host: LocalHost): JsonObject = buildJsonObject {
        putJsonObject("implementation") {
            put("name", "Ox for Android")
            put("version", BuildConfig.VERSION_NAME)
            put("build", BuildConfig.VERSION_CODE.toString())
        }
        putJsonObject("device") { put("name", Device.name) }
        putJsonObject("profile") {
            put("id", host.profileId)
            put("name", host.profile().name)
        }
        putJsonObject("protocols") {
            putJsonArray("rpc") { add(ProfileProtocol.contractVersion) }
            putJsonArray("repository") { RuntimeProtocols.repository.forEach { add(it) } }
        }
        putJsonArray("methods") { methods.forEach { add(it.rawValue) } }
    }

    val methods: List<Method> = listOf(
        Method.Describe, Method.ListProviders, Method.ListConversations, Method.NewConversation, Method.ViewConversation, Method.ConversationUsage,
        Method.SendConversation, Method.StopConversation, Method.RespondConversation, Method.SetConversationServices, Method.SetConversationModel,
        Method.ListServices, Method.RenameConversation, Method.PinConversation, Method.DeleteConversation, Method.GetConversation, Method.OpenConversation,
        Method.InspectProfile, Method.UpdateProfile, Method.GetLogs, Method.ListSkills, Method.ListRepositories, Method.ConnectRepositoryFolder,
        Method.DisconnectRepositoryFolder, Method.BranchConversation, Method.EditConversation, Method.RetryFailedConversation,
        Method.CancelQueuedConversation, Method.DownloadFile, Method.ListFolderGrants, Method.MountFolder, Method.AssignFolder, Method.UnmountFolder,
        Method.InvokeAction, Method.Evaluate, Method.RefreshServiceAuth, Method.SyncServices, Method.VmInspect, Method.VmFunctions, Method.VmCall,
        Method.VmEval, Method.ListAgents, Method.AddAgent, Method.RemoveAgent, Method.ListAgentConversations, Method.ConversationRepositoryStatus,
        Method.ConversationRepositoryDiff, Method.ConversationRepositorySwitch,
    ) + if (BuildConfig.DEBUG) listOf(
        Method.SetRegion, Method.SetKey, Method.BootstrapFiles, Method.WriteFile, Method.DurableStorage,
        Method.GetComposerFormatting, Method.SetComposerDraft, Method.SetComposerMarkedText, Method.SetPasteboardImage,
        Method.SetPasteboardRichText, Method.StageSharedNote, Method.SetEditDraft,
    ) else emptyList()

    suspend fun handle(data: String, host: LocalHost): String? {
        val value = runCatching { json.parseToJsonElement(data) }.getOrNull() ?: return failure(null, PARSE_ERROR, "Parse error").toString()
        if (value is JsonArray) {
            if (value.isEmpty() || value.size > MAX_BATCH) return failure(null, INVALID_REQUEST, "Invalid Request").toString()
            val responses = value.mapNotNull { request(it, host) }
            return if (responses.isEmpty()) null else JsonArray(responses).toString()
        }
        return request(value, host)?.toString()
    }

    private suspend fun request(value: JsonElement, host: LocalHost): JsonElement? {
        val fields = value as? JsonObject
        val name = (fields?.get("method") as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull
        val id = fields?.get("id")
        if (fields == null || (fields["jsonrpc"] as? JsonPrimitive)?.contentOrNull != "2.0" || name == null || !validID(id)) {
            return failure(null, INVALID_REQUEST, "Invalid Request")
        }
        val params = when (val raw = fields["params"]) {
            null, JsonArray(emptyList()) -> JsonObject(emptyMap())
            is JsonObject -> raw
            else -> return id?.let { failure(it, INVALID_PARAMS, "Parameters must be an object") }
        }
        val logRequest = (id as? JsonPrimitive)?.takeIf { it !is JsonNull }?.content?.take(64)?.let(::LogRequest)
        val started = System.nanoTime()
        val response = LogContext.withRequest(logRequest) {
            try {
                val result = host.requestFromNetwork(name, params)
                OxLog.debug("ProfileRPC.completed", "method" to name, "durationMs" to milliseconds(started))
                buildJsonObject {
                    put("jsonrpc", "2.0")
                    put("id", id ?: JsonNull)
                    put("result", result)
                }
            } catch (error: CancellationException) {
                throw error
            } catch (error: HostError.Rpc) {
                failed(name, error.code, error, started)
                failure(id, error.code, error.message ?: "Request failed")
            } catch (error: Exception) {
                failed(name, INTERNAL_ERROR, error, started)
                failure(id, INTERNAL_ERROR, error.message ?: "Request failed")
            }
        }
        logRequest?.finish()
        return if (id == null) null else response
    }

    private fun failed(method: String, code: Int, error: Exception, started: Long) {
        OxLog.warning(
            "ProfileRPC.failed", "method" to method, "code" to code, "durationMs" to milliseconds(started),
            "message" to LogPrivacy.text(error.message.orEmpty(), 300),
        )
    }

    private fun milliseconds(started: Long) = (System.nanoTime() - started) / 1_000_000

    private fun validID(id: JsonElement?): Boolean =
        id == null || id is JsonNull || (id is JsonPrimitive && (id.isString || id.content.toDoubleOrNull() != null))

    private fun failure(id: JsonElement?, code: Int, message: String) = buildJsonObject {
        put("jsonrpc", "2.0")
        put("id", id ?: JsonNull)
        putJsonObject("error") {
            put("code", code)
            put("message", message)
        }
    }

    private const val PARSE_ERROR = -32700
    private const val INVALID_REQUEST = -32600
    private const val INVALID_PARAMS = -32602
    private const val INTERNAL_ERROR = -32603
    private const val MAX_BATCH = 64
    private val json = Json { ignoreUnknownKeys = true }
}

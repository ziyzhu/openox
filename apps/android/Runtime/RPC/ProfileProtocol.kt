package ai.openox.ox.runtime.rpc

import ai.openox.ox.client.automation.ClientAutomation
import ai.openox.ox.BuildConfig
import ai.openox.ox.android.remote.HostError
import ai.openox.ox.diagnostics.OxLog
import ai.openox.ox.runtime.LocalHost
import ai.openox.ox.runtime.LocalHost.Companion.INTERNAL_ERROR
import ai.openox.ox.runtime.LocalHost.Companion.INVALID_PARAMS
import ai.openox.ox.runtime.LocalHost.Companion.METHOD_NOT_FOUND
import ai.openox.ox.runtime.conversations.create
import ai.openox.ox.runtime.conversations.delete
import ai.openox.ox.runtime.conversations.save
import ai.openox.ox.runtime.conversations.session
import ai.openox.ox.runtime.conversations.setModel
import ai.openox.ox.runtime.services.Services
import android.content.Context
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.add
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.put
import ai.openox.ox.runtime.conversationRows
import ai.openox.ox.runtime.listConversations
import ai.openox.ox.runtime.listConversationsResult
import ai.openox.ox.runtime.respondToPrompt
import ai.openox.ox.runtime.ConversationSendMode
import ai.openox.ox.runtime.sendText
import ai.openox.ox.runtime.stopConversation

internal suspend fun LocalHost.serve(method: String, params: JsonObject, fromApp: Boolean): JsonElement = withContext(serial) {
    try {
        if (method != "profile.describe") profile.await()
        if (method.startsWith("debug.") && !BuildConfig.DEBUG) throw HostError.Rpc(METHOD_NOT_FOUND, "$method is not available on this device yet")
        when (method) {
            "profile.describe" -> ProfileRPC.description(this@serve)
            "providers.list" -> listProviders()
            "conversations.list" -> ProfileProtocol.listConversationsResult(ProfileProtocol.conversationRows(listConversations()) { remoteAgents.agent(it.endpoint)?.name ?: it.endpoint })
            "conversations.new" -> create(params)
            "conversations.view" -> view(session(params), completeHistory = !fromApp)
            "conversations.usage" -> usage(session(params))
            "conversations.get", "conversations.open" -> snapshot(session(params))
            "conversations.send" -> sendText(session(params), params, if ((params["wait"] as? JsonPrimitive)?.booleanOrNull == false) ConversationSendMode.Enqueue else ConversationSendMode.UntilAttention).json()
            "conversations.stop" -> stopConversation(session(params)).json()
            "conversations.respond" -> respondToPrompt(session(params), params, fromApp)
            "conversations.setModel" -> setModel(session(params), params)
            "conversations.setServices" -> {
                val domains = (params["domains"] as? JsonArray).orEmpty().mapNotNull { (it as? JsonPrimitive)?.contentOrNull }
                services.assign(session(params).number, domains)
                JsonObject(emptyMap())
            }
            "services.list" -> serviceRows()
            "profile.inspect" -> handleInspectProfile()
            "profile.update" -> handleUpdateProfile(params)
            "logs.list" -> handleGetLogs(params)
            "skills.list" -> handleListSkills()
            "agents.list" -> handleListAgents()
            "agents.add" -> handleAddAgent(params)
            "agents.remove" -> handleRemoveAgent(params)
            "agents.conversations" -> handleListAgentConversations(params)
            "repositories.list" -> handleListRepositories()
            "repositories.connectFolder" -> handleConnectRepositoryFolder(params)
            "repositories.disconnectFolder" -> handleDisconnectRepositoryFolder(params)
            "conversations.branch" -> handleBranchConversation(session(params), params)
            "conversations.edit" -> handleEditConversation(session(params), params, params.text("text") ?: throw HostError.Rpc(INVALID_PARAMS, "provide a message"))
            "conversations.retryFailed" -> handleRetryFailedConversation(session(params))
            "conversations.cancelQueued" -> handleCancelQueuedConversation(session(params), params)
            "conversations.repositoryStatus" -> handleConversationRepository(session(params), params, "repositories.status")
            "conversations.repositoryDiff" -> handleConversationRepository(session(params), params, "repositories.diff")
            "conversations.repositorySwitch" -> handleConversationRepository(session(params), params, "repositories.switch")
            "files.download" -> handleDownloadFile(params)
            "files.list" -> handleListFolderGrants()
            "files.mount" -> handleMountFolder()
            "files.assign" -> handleAssignFolder(params)
            "files.unmount" -> handleUnmountFolder(params)
            "services.invoke" -> handleInvokeAction(params)
            "services.evaluate" -> handleEvaluate(params)
            "services.refreshAuth" -> handleRefreshServiceAuth(params)
            "services.sync" -> handleSyncServices()
            "vm.inspect" -> handleVMInspect(params)
            "vm.functions" -> handleVMFunctions(params)
            "vm.call" -> handleVMCall(params)
            "vm.eval" -> handleVMEval(params)
            "conversations.rename" -> save(session(params)) { put("title", params.text("title") ?: throw HostError.Rpc(INVALID_PARAMS, "provide a title")) }
            "conversations.pin" -> save(session(params)) { put("favorite", (params["pinned"] as? JsonPrimitive)?.booleanOrNull == true) }
            "conversations.delete" -> delete(session(params))
            "debug.region.set" -> handleSetRegion(params)
            "debug.providers.setKey" -> handleSetKey(params)
            "debug.artifacts.bootstrap" -> handleBootstrapFiles(params)
            "debug.artifacts.write" -> handleWriteFile(params)
            "debug.durable.storage" -> handleDurableStorage(params)
            in ClientAutomation.methods -> ClientAutomation.perform(application, method, params)
            else -> throw HostError.Rpc(METHOD_NOT_FOUND, "$method is not available on this device yet")
        }
    } catch (error: CancellationException) {
        throw error
    } catch (error: HostError) {
        throw error
    } catch (error: Exception) {
        OxLog.warning("localHost.request.failed", error, "method" to method)
        throw HostError.Rpc(INTERNAL_ERROR, error.message?.lineSequence()?.firstOrNull() ?: "The on-device Host failed")
    }
}

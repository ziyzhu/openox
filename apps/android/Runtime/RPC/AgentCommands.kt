package ai.openox.ox.runtime.rpc

import ai.openox.ox.android.remote.HostError
import ai.openox.ox.diagnostics.OxLog
import ai.openox.ox.runtime.LocalHost
import ai.openox.ox.runtime.LocalHost.Companion.INVALID_PARAMS
import ai.openox.ox.runtime.conversations.remoteConversations
import ai.openox.ox.runtime.agent.connection.RemoteAgent
import ai.openox.ox.runtime.agent.connection.RemoteAgentDirectory
import ai.openox.ox.runtime.agent.connection.RemoteAgentStatus
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.addJsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonArray

/** agents.list/add/remove/conversations, as iOS ProfileProtocol AgentCommands. */
internal fun LocalHost.agentRow(agent: RemoteAgent): JsonObject = buildJsonObject {
    put("name", agent.name)
    put("endpoint", agent.endpoint)
    when (val status = remoteAgents.statuses[agent.endpoint]) {
        is RemoteAgentStatus.Online -> {
            put("status", "online")
            put("implementation", status.implementation)
            put("version", status.version)
            put("machine", status.machine)
            status.cwd?.let { put("folder", it) }
        }
        is RemoteAgentStatus.Offline -> {
            put("status", "offline")
            put("error", status.error)
        }
        RemoteAgentStatus.Checking, null -> put("status", "checking")
    }
    putJsonArray("models") {
        remoteAgents.models[agent.endpoint].orEmpty().forEach { model ->
            addJsonObject {
                put("provider", model.reference.provider)
                put("id", model.reference.id)
                put("name", model.name)
                put("reasoning", model.reasoning)
            }
        }
    }
}

internal suspend fun LocalHost.handleListAgents(): JsonElement {
    remoteAgents.refreshAll()
    return buildJsonObject { putJsonArray("agents") { remoteAgents.agents.forEach { add(agentRow(it)) } } }
}

internal suspend fun LocalHost.handleAddAgent(params: JsonObject): JsonElement {
    val name = params.field("name")?.trim()?.takeIf { it.isNotEmpty() && it.length <= 100 } ?: throw HostError.Rpc(INVALID_PARAMS, "provide an agent name")
    val endpoint = params.field("endpoint")?.let(RemoteAgentDirectory::endpoint) ?: throw HostError.Rpc(INVALID_PARAMS, "invalid agent endpoint")
    val agent = try {
        remoteAgents.add(name, endpoint)
    } catch (error: IllegalStateException) {
        throw HostError.Rpc(INVALID_PARAMS, error.message ?: "invalid agent")
    }
    remoteAgents.refresh(endpoint)
    OxLog.info("profileRPC.agents.add", "endpoint" to endpoint)
    return buildJsonObject { put("agent", agentRow(agent)) }
}

internal fun LocalHost.handleRemoveAgent(params: JsonObject): JsonElement {
    val endpoint = params.field("endpoint")?.let(RemoteAgentDirectory::endpoint) ?: throw HostError.Rpc(INVALID_PARAMS, "invalid agent endpoint")
    remoteAgents.remove(endpoint)
    OxLog.info("profileRPC.agents.remove", "endpoint" to endpoint)
    return JsonObject(emptyMap())
}

internal suspend fun LocalHost.handleListAgentConversations(params: JsonObject): JsonElement {
    val endpoint = params.field("endpoint")?.let(RemoteAgentDirectory::endpoint) ?: throw HostError.Rpc(INVALID_PARAMS, "invalid agent endpoint")
    val listing = try {
        remoteAgents.client(endpoint).call("conversations.list") as? JsonObject
    } catch (error: Exception) {
        if (error is kotlinx.coroutines.CancellationException) throw error
        throw HostError.Rpc(INVALID_PARAMS, error.message ?: "The agent is unavailable")
    }
    val known = remoteConversations(endpoint)
    return buildJsonObject {
        putJsonArray("conversations") {
            (listing?.get("conversations") as? JsonArray).orEmpty().forEach { value ->
                val fields = value as? JsonObject ?: return@forEach
                val id = fields.field("id") ?: return@forEach
                addJsonObject {
                    put("id", id)
                    put("title", fields.field("title").orEmpty())
                    put("cwd", fields.field("cwd").orEmpty())
                    put("state", fields.field("state") ?: "idle")
                    put("origin", fields.field("origin") ?: "terminal")
                    put("updatedAt", fields.field("updatedAt").orEmpty())
                    known[id]?.let { put("hostConversationId", it) }
                }
            }
        }
    }
}

private fun JsonObject.field(key: String) = (this[key] as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull

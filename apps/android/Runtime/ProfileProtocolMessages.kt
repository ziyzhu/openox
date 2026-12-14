package ai.openox.ox.runtime

import ai.openox.ox.runtime.agent.connection.RemoteAgentBinding
import ai.openox.ox.runtime.rpc.ProfileProtocol
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.add
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonArray
import kotlinx.serialization.json.putJsonObject

internal fun ProfileProtocol.conversationRows(summaries: List<ConversationSummary>, agentName: (RemoteAgentBinding) -> String): JsonArray =
    JsonArray(summaries.map { summary ->
        buildJsonObject {
            put("id", summary.id)
            put("title", summary.title)
            put("model", summary.model)
            put("createdAt", summary.createdAt.toString())
            put("lastActivity", summary.lastActivity?.toString())
            put("active", summary.active)
            put("state", summary.state)
            summary.agent?.let { binding ->
                putJsonObject("agent") {
                    put("name", agentName(binding))
                    put("endpoint", binding.endpoint)
                    binding.conversationID?.let { put("conversationId", it) }
                    binding.model?.let { put("model", "${it.provider}/${it.id}") }
                }
            }
            put("pinned", summary.pinned)
            put("status", summary.status)
            summary.parentID?.let { put("parentId", it) }
        }
    })

internal fun ProfileProtocol.listConversationsResult(rows: JsonArray): JsonObject = buildJsonObject { put("conversations", rows) }

internal fun ProfileProtocol.bootstrapFilesResult(artifacts: List<String>): JsonObject = buildJsonObject {
    putJsonArray("artifacts") { artifacts.forEach { add(it) } }
}


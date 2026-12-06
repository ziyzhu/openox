package ai.openox.ox.runtime.agent.connection

import kotlinx.serialization.Serializable

@Serializable
data class AgentModelReference(val provider: String, val id: String)

/** A conversation's link to a conversation on a remote agent, as iOS RemoteAgentBinding. */
@Serializable
data class RemoteAgentBinding(
    val endpoint: String,
    val conversationID: String? = null,
    val model: AgentModelReference? = null,
    val thinkingLevel: String? = null,
    val folder: String? = null,
    val cwd: String? = null,
    val lastSeq: Int? = null,
    val detached: Boolean? = null,
)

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
    val repositories: List<RemoteGitRepository>? = null,
)

/** A git repository the agent ran git in, as iOS RemoteGitRepository; dates stay ISO 8601 strings. */
@Serializable
data class RemoteGitRepository(val root: String, val name: String, val remote: String? = null, val summary: RemoteGitSummary? = null)

@Serializable
data class RemoteGitSummary(val branch: String? = null, val ahead: Int, val behind: Int, val changes: Int, val checkedAt: String)

package ai.openox.ox.runtime

import ai.openox.ox.runtime.agent.connection.RemoteAgentBinding
import java.time.Instant

data class ConversationSummary(
    val id: String,
    val title: String,
    val model: String?,
    val createdAt: Instant,
    val lastActivity: Instant?,
    val active: Boolean,
    val state: String,
    val agent: RemoteAgentBinding?,
    val pinned: Boolean,
    val status: String,
    val parentID: String?,
)

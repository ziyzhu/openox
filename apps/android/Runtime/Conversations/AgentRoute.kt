package ai.openox.ox.runtime.conversations

import ai.openox.ox.diagnostics.OxLog
import ai.openox.ox.runtime.LocalHost
import ai.openox.ox.runtime.LocalHost.Run
import ai.openox.ox.runtime.LocalHost.Session
import ai.openox.ox.runtime.agent.connection.RemoteAgentBinding

sealed interface AgentRoute {
    data object Local : AgentRoute
    data class Remote(val binding: RemoteAgentBinding) : AgentRoute
}

internal val Session.agentRoute: AgentRoute get() = remoteAgent?.let(AgentRoute::Remote) ?: AgentRoute.Local

internal fun LocalHost.detachForTermination(session: Session) {
    val route = session.agentRoute
    if (route is AgentRoute.Remote) {
        OxLog.info("Conversation.detach", "conversation" to session.number, "reason" to "termination")
        route.binding.conversationID?.let { remoteAgents.client(route.binding.endpoint).close(it) }
    }
    (session.run as? Run.Active)?.job?.cancel()
}

import Foundation

enum AgentRoute {
    case local
    case remote(RemoteAgentBinding)
}

extension Conversation {
    var agentRoute: AgentRoute { remoteAgent.map(AgentRoute.remote) ?? .local }

    func detachForTermination() {
        if case .remote = agentRoute, let remoteSession {
            Log.session.info("Conversation.detach id=\(id) reason=termination")
            remoteSession.detach()
        }
        cancelAll()
    }
}

import Foundation

nonisolated struct AgentModelReference: Codable, Equatable, Hashable, Sendable {
    var provider: String
    var id: String
}

nonisolated struct RemoteAgentBinding: Codable, Equatable, Sendable {
    var endpoint: URL
    var conversationID: String?
    var model: AgentModelReference?
    var thinkingLevel: String?
    var folder: String?
    var cwd: String?
    var lastSeq: Int?
    var detached: Bool?
    var repositories: [RemoteGitRepository]?
}

nonisolated struct RemoteGitRepository: Codable, Equatable, Hashable, Sendable {
    var root: String
    var name: String
    var remote: String?
}

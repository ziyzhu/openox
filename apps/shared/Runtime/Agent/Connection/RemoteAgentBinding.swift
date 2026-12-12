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
    var summary: RemoteGitSummary?
}

nonisolated struct RemoteGitSummary: Codable, Equatable, Hashable, Sendable {
    var branch: String?
    var ahead: Int
    var behind: Int
    var changes: Int
    var checkedAt: Date
}

nonisolated struct RemoteGitStatus: Codable, Equatable, Sendable {
    struct Commit: Codable, Equatable, Hashable, Sendable {
        var sha: String
        var subject: String
        var date: Date?
    }

    struct Change: Codable, Equatable, Hashable, Sendable {
        var path: String
        var status: String
        var added: Int?
        var deleted: Int?
    }

    var branch: String?
    var upstream: String?
    var ahead: Int
    var behind: Int
    var changes: Int
    var commits: [Commit]
    var files: [Change]
    var truncated: Bool
    var checkedAt: Date
    var branches: [String]?

    var summary: RemoteGitSummary {
        RemoteGitSummary(branch: branch, ahead: ahead, behind: behind, changes: changes, checkedAt: checkedAt)
    }

    static func decode(_ value: JSONValue) throws -> Self {
        try decoder.decode(Self.self, from: JSONEncoder().encode(value))
    }

    struct CommitFiles: Codable, Equatable, Sendable {
        var body: String
        var files: [Change]
        var truncated: Bool
    }

    struct Diff: Codable, Equatable, Sendable {
        var diff: String
        var binary: Bool
        var truncated: Bool
    }

    static let decoder: JSONDecoder = {
        let decoder = JSONDecoder()
        decoder.dateDecodingStrategy = .custom { decoder in
            let text = try decoder.singleValueContainer().decode(String.self)
            if let date = try? Date(text, strategy: .iso8601.year().month().day().time(includingFractionalSeconds: true)) { return date }
            return try Date(text, strategy: .iso8601)
        }
        return decoder
    }()
}

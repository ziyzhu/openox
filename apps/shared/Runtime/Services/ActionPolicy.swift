import Foundation

nonisolated enum ActionPolicy: String, Codable, CaseIterable, Identifiable, Sendable {
    case ask
    case allow
    case block

    var id: String { rawValue }
}

nonisolated struct ActionPolicyConfiguration: Codable, Equatable, Sendable {
    static let currentFormat = 2
    static let legacyFormat = 1

    let format: Int
    var defaultPolicy: ActionPolicy?
    var sources: [String: ActionPolicy]
    var actions: [String: ActionPolicy]

    init(
        format: Int = currentFormat,
        defaultPolicy: ActionPolicy? = nil,
        sources: [String: ActionPolicy] = [:],
        actions: [String: ActionPolicy] = [:]
    ) {
        self.format = format
        self.defaultPolicy = defaultPolicy
        self.sources = sources
        self.actions = actions
    }

    func validate() throws {
        guard format == Self.currentFormat else {
            throw StorageMigrationError.invalidApplicationStorage("Action policies")
        }
    }

    static func load() throws -> Self {
        let url = AppStoragePaths.actionPolicies
        guard FileManager.default.fileExists(atPath: url.path) else { return Self() }
        let value = try JSONDecoder().decode(Self.self, from: Data(contentsOf: url))
        try value.validate()
        return value
    }

    func save() throws {
        try validate()
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.prettyPrinted, .sortedKeys]
        let url = AppStoragePaths.actionPolicies
        try FileManager.default.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
        try encoder.encode(self).write(to: url, options: .atomic)
    }

    enum Origin: String {
        case action, source, `default`, actionDefault
    }

    func policy(for action: String, default actionDefault: ActionPolicy) -> ActionPolicy {
        resolve(action, default: actionDefault).policy
    }

    func resolve(_ action: String, default actionDefault: ActionPolicy) -> (policy: ActionPolicy, origin: Origin) {
        if let explicit = actions[action] { return (explicit, .action) }
        let inherited: (policy: ActionPolicy, origin: Origin)? = sources[Self.sourceID(for: action)].map { ($0, .source) }
            ?? defaultPolicy.map { ($0, .default) }
        guard let inherited, inherited.policy != .allow || actionDefault == .allow else { return (actionDefault, .actionDefault) }
        return inherited
    }

    static func sourceID(for action: String) -> String {
        let attachPrefix = "ox.service.attach:"
        if action.hasPrefix(attachPrefix) {
            return String(action.dropFirst(attachPrefix.count))
        }
        if action.hasPrefix("ox.") { return "ox" }
        guard let separator = action.lastIndex(of: ":") else { return "ox" }
        let namespace = String(action[..<separator])
        for prefix in ["web:", "api:", "mcp:"] where namespace.hasPrefix(prefix) {
            return String(namespace.dropFirst(prefix.count))
        }
        return namespace
    }

    static func sourceID(forServiceNamespace namespace: String) -> String {
        sourceID(for: "\(namespace):action")
    }
}

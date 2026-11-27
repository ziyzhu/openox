import Foundation

extension ProfileProtocol {
    struct ComposerFormattingResult: Encodable {
        let text: String
        let hasForegroundColor: Bool
        let visibleHasOrangeForeground: Bool
        let visibleHasPrimaryForeground: Bool
        let visibleHasMarkedText: Bool
    }

    struct BootstrapFilesResult: Encodable {
        let artifacts: [String]?
    }

    struct WebsiteDataResult: Encodable {
        let data: Data?
        let bytes: Int?
    }

    static func conversationRows(_ summaries: [ConversationSummary]) -> [ConversationRow] {
        summaries.map { summary in
            ConversationRow(
                id: summary.id.uuidString,
                title: summary.title,
                model: summary.model.map(JSONValue.string) ?? .null,
                createdAt: iso(summary.createdAt),
                lastActivity: summary.lastActivity.map { .string(iso($0)) } ?? .null,
                active: summary.active,
                state: summary.state,
                agent: summary.agent.map { binding in
                    ConversationAgent(name: RemoteAgentDirectory.shared.displayName(for: binding.endpoint), endpoint: binding.endpoint.absoluteString,
                                      conversationId: binding.conversationID, model: binding.model.map { "\($0.provider)/\($0.id)" })
                },
                pinned: summary.pinned,
                scheduled: summary.scheduled,
                status: summary.status,
                parentId: summary.parentID?.uuidString
            )
        }
    }

    struct ConversationRow: Encodable {
        let id: String
        let title: String
        let model: JSONValue
        let createdAt: String
        let lastActivity: JSONValue
        let active: Bool
        let state: String
        let agent: ConversationAgent?
        let pinned: Bool
        let scheduled: Bool
        let status: String
        let parentId: String?
    }

    struct ConversationAgent: Encodable {
        let name: String
        let endpoint: String
        let conversationId: String?
        let model: String?
    }

    struct ListConversationsResult: Encodable {
        let conversations: [ConversationRow]?
    }

    struct ModelRow: Encodable {
        let id: String
        let providerModelID: String
        let variant: String?
        let displayName: String
        let maxTokens: Int
        let maxContext: Int
        let supportsTools: Bool
        let reasoning: Bool
        let reasoningEfforts: [String]
        let selectedReasoningEffort: String?
        let inputModalities: [String]
        let outputModalities: [String]
        let wireProtocol: String?
    }

    struct ProviderRow: Encodable {
        let id: String
        let displayName: String
        let regions: [String]
        let supportsTools: Bool
        let reasoningPolicy: String
        let promptCacheRouting: String?
        let maxTokensField: String?
        let credentialID: String
        let endpoint: String?
        let models: [ModelRow]
    }

    struct ListProvidersResult: Encodable {
        let region: String
        let providers: [ProviderRow]
        let defaultModel: DefaultModel?
    }

    struct DefaultModel: Encodable {
        let providerId: String
        let modelId: String
    }

    struct DebugLogRow: Encodable {
        let seq: Int
        let time: String
        let level: String
        let category: String
        let thread: String
        let location: String
        let message: String
        let launch: String?
        let conversation: String?
        let submission: String?
        let turn: String?
        let request: String?
        let error: LogError?
    }

    struct GetLogsResult: Encodable {
        let logs: [DebugLogRow]
        let nextCursor: String?
        let hasMore: Bool
    }

    struct RepositorySaveGateResult: Encodable {
        let entered: Bool?
    }

}

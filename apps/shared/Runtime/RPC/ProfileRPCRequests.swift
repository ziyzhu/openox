import Foundation

extension ProfileProtocol {
    static let contractVersion = 5

    enum Method: String, CaseIterable {
        case describe = "profile.describe"
        case inspectProfile = "profile.inspect"
        case updateProfile = "profile.update"
        case listFolderGrants = "files.list"
        case mountFolder = "files.mount"
        case assignFolder = "files.assign"
        case unmountFolder = "files.unmount"
        case downloadFile = "files.download"
        case listRepositories = "repositories.list"
        case connectRepositoryFolder = "repositories.connectFolder"
        case disconnectRepositoryFolder = "repositories.disconnectFolder"
        case durableStorage = "debug.durable.storage"
        case durableConversation = "debug.durable.conversation"
        case invokeAction = "services.invoke"
        case evaluate = "services.evaluate"
        case reloadService = "services.reload"
        case refreshServiceAuth = "services.refreshAuth"
        case listServices = "services.list"
        case syncServices = "services.sync"
        case listConversations = "conversations.list"
        case getConversation = "conversations.get"
        case openConversation = "conversations.open"
        case respondConversation = "conversations.respond"
        case newConversation = "conversations.new"
        case sendConversation = "conversations.send"
        case stopConversation = "conversations.stop"
        case viewConversation = "conversations.view"
        case conversationUsage = "conversations.usage"
        case renameConversation = "conversations.rename"
        case pinConversation = "conversations.pin"
        case deleteConversation = "conversations.delete"
        case branchConversation = "conversations.branch"
        case retryFailedConversation = "conversations.retryFailed"
        case editConversation = "conversations.edit"
        case cancelQueuedConversation = "conversations.cancelQueued"
        case conversationRepositoryStatus = "conversations.repositoryStatus"
        case conversationRepositoryDiff = "conversations.repositoryDiff"
        case conversationRepositorySwitch = "conversations.repositorySwitch"
        case setConversationServices = "conversations.setServices"
        case listSkills = "skills.list"
        case listProviders = "providers.list"
        case listAgents = "agents.list"
        case addAgent = "agents.add"
        case removeAgent = "agents.remove"
        case listAgentConversations = "agents.conversations"
        case getLogs = "logs.list"
        case getComposerFormatting = "debug.composer.formatting"
        case repositoryGate = "debug.repositories.saveGate"
        case vmInspect = "vm.inspect"
        case vmFunctions = "vm.functions"
        case vmCall = "vm.call"
        case vmEval = "vm.eval"
        case bootstrapFiles = "debug.artifacts.bootstrap"
        case writeFile = "debug.artifacts.write"
        case exportWebsiteData = "debug.websiteData.export"
        case restoreWebsiteData = "debug.websiteData.restore"
        case setKey = "debug.providers.setKey"
        case setRegion = "debug.region.set"
        case setAttachedService = "debug.conversations.attachServices"
        case setComposerDraft = "debug.composer.setDraft"
        case setComposerMarkedText = "debug.composer.setMarkedText"
        case setPasteboardImage = "debug.pasteboard.setImage"
        case setPasteboardRichText = "debug.pasteboard.setRichText"
        case stageSharedNote = "debug.share.stageNote"
        case setEditDraft = "debug.conversation.setEditDraft"
    }

    struct EmptyRequest: Decodable {}

    struct UpdateProfileRequest: Decodable {
        let name: String?
        let memory: String?
        let soul: String?
    }

    struct FolderGrantRequest: Decodable {
        let grantId: String
    }

    struct DownloadFileRequest: Decodable {
        let conversationId: String?
        let path: String?
        let attachmentId: String?
        let transferId: String?
    }

    struct MountedRepositoryRequest: Decodable {
        let path: String
    }

    struct RepositoryIDRequest: Decodable {
        let repositoryId: String
    }

    struct DurableCommandParameters: Decodable {
        let caseID: String
        let action: String
    }

    struct ActionRequest: Decodable {
        let domain: String
        let action: String
        let args: JSONValue?
        let approve: Bool?
        let session: JSONValue?
        let pageUrl: String?
    }

    struct EvaluateRequest: Decodable {
        let domain: String
        let script: String
    }

    struct ServiceRequest: Decodable {
        let domain: String
    }

    struct ConversationRequest: Decodable {
        let conversationId: String?
    }

    struct RespondConversationRequest: Decodable {
        let conversationId: String?
        let promptId: String
        let answer: String
    }

    struct NewConversationRequest: Decodable {
        let temporary: Bool?
        let providerId: String?
        let modelId: String?
        let agentEndpoint: String?
    }

    struct SendConversationRequest: Decodable {
        let conversationId: String?
        let text: String
        let wait: Bool?
        let attachments: [AttachmentInput]?
        let skill: String?
    }

    struct ConversationIDRequest: Decodable {
        let conversationId: String
    }

    struct RenameConversationRequest: Decodable {
        let conversationId: String
        let title: String
    }

    struct PinConversationRequest: Decodable {
        let conversationId: String
        let pinned: Bool
    }

    struct ConversationBlockRequest: Decodable {
        let conversationId: String
        let blockId: String
    }

    struct EditConversationRequest: Decodable {
        let conversationId: String
        let blockId: String
        let text: String
    }

    struct ConversationRepositoryRequest: Decodable {
        let conversationId: String
        let root: String
    }

    struct ConversationRepositoryDiffRequest: Decodable {
        let conversationId: String
        let root: String
        let path: String
    }

    struct ConversationRepositorySwitchRequest: Decodable {
        let conversationId: String
        let root: String
        let branch: String
    }

    struct ConversationServicesRequest: Decodable {
        let conversationId: String
        let domains: [String]
    }

    struct AddAgentRequest: Decodable {
        let name: String
        let endpoint: String
    }

    struct AgentEndpointRequest: Decodable {
        let endpoint: String
    }

    struct GetLogsRequest: Decodable {
        let limit: Int?
        let cursor: String?
        let level: String?
        let category: String?
        let query: String?
        let since: String?
        let launch: String?
        let conversation: String?
        let request: String?
    }

    struct RepositoryGateRequest: Decodable {
        let domain: String
        let action: String
    }

    struct VMRequest: Decodable {
        let sessionId: String?
    }

    struct VMFunctionsRequest: Decodable {
        let function: String?
    }

    struct VMCallRequest: Decodable {
        let sessionId: String?
        let function: String
        let arguments: JSONValue
    }

    struct VMEvalRequest: Decodable {
        let sessionId: String?
        let script: String
    }

    struct BootstrapFilesRequest: Decodable {
        let artifacts: [BootstrapFileInput]
    }

    struct WriteFileRequest: Decodable {
        let name: String
        let data: Data
    }

    struct RestoreWebsiteDataRequest: Decodable {
        let data: Data
    }

    struct SetKeyRequest: Decodable {
        let providerId: String
        let key: String?
        let region: LLMRegion?
    }

    struct SetRegionRequest: Decodable {
        let region: String
    }

    struct SetAttachedServiceRequest: Decodable {
        let domain: String?
        let domains: [String]?
    }

    struct PromptRequest: Decodable {
        let prompt: String
    }

    struct BootstrapFileInput: Decodable {
        let name: String
        let data: Data
    }

    struct AttachmentInput: Decodable {
        let name: String
        let data: Data
    }
}

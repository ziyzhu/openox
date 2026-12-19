import Foundation

nonisolated enum A11yID {
    enum Startup {
        static let status = "startup.status"
    }

    enum Onboarding {
        static let complete = "onboarding.complete"
        static let startFree = "onboarding.startFree"
        static let chooseProvider = "onboarding.chooseProvider"
        static let toast = "onboarding.toast"
    }

    enum WhatsNew {
        static func page(_ version: String) -> String { "whatsNew.page.\(version)" }
        static func done(_ version: String) -> String { "whatsNew.done.\(version)" }
        static func release(_ version: String) -> String { "whatsNew.release.\(version)" }
        static let loading = "whatsNew.loading"
        static let unavailable = "whatsNew.unavailable"
    }

    enum NotificationSetup {
        static let permission = "notifications.permission"
    }

    enum SkillImport {
        static let preview = "skillImport.preview"
        static let cancel = "skillImport.cancel"
        static let add = "skillImport.add"
        static let replace = "skillImport.replace"
        static let copy = "skillImport.copy"
    }

    enum ConversationImport {
        static let preview = "conversationImport.preview"
        static let cancel = "conversationImport.cancel"
        static let add = "conversationImport.add"
    }

    enum Sidebar {
        static let panel = "sidebar.panel"
        static let title = "sidebar.title"
        static let search = "sidebar.search"
        static let resizer = "sidebar.resizer"
        static let newConversation = "sidebar.newConversation"
        static let settings = "sidebar.settings"
        static let services = "sidebar.services"
        static let files = "sidebar.files"
        static let skills = "sidebar.skills"
        static func row(_ sessionId: String) -> String { "sidebar.row.\(sessionId)" }
        static func deleteRow(_ sessionId: String) -> String { "sidebar.deleteRow.\(sessionId)" }
        static func renameRow(_ sessionId: String) -> String { "sidebar.renameRow.\(sessionId)" }
        static func favoriteRow(_ sessionId: String) -> String { "sidebar.favoriteRow.\(sessionId)" }
    }

    enum Files {
        static let ready = "files.ready"
        static let transitioning = "files.transitioning"
        static let search = "files.search"
        static let filterAndSort = "files.filterAndSort"
        static let add = "files.add"
        static let renameName = "files.rename.name"
        static let renameCancel = "files.rename.cancel"
        static let renameSubmit = "files.rename.submit"
        static let renameFailureDismiss = "files.rename.failure.dismiss"
        static let deleteCancel = "files.delete.cancel"
        static let deleteConfirm = "files.delete.confirm"
        static let deleteFailureDismiss = "files.delete.failure.dismiss"
        static func item(_ id: String) -> String { "files.item.\(id)" }
        static func filter(_ id: String) -> String { "files.filter.\(id)" }
        static func save(_ id: String) -> String { "files.save.\(id)" }
        static func share(_ id: String) -> String { "files.share.\(id)" }
        static func rename(_ id: String) -> String { "files.rename.\(id)" }
        static func delete(_ id: String) -> String { "files.delete.\(id)" }
    }

    enum Settings {
        static let close = "settings.close"
        static let whatsNew = "settings.whatsNew"
        static let defaultModel = "settings.defaultModel"
        static let defaultModelSearch = "settings.defaultModel.search"
        static func defaultModelOption(_ id: String) -> String { "settings.defaultModel.option.\(id)" }
        static let customProviderName = "settings.customProviderName"
        static let customProviderURL = "settings.customProviderURL"
        static let customProviderKey = "settings.customProviderKey"
        static let language = "settings.language"
        static let speechLanguage = "settings.speechLanguage"
        static let profileAllowConnections = "settings.profile.allowConnections"
        static let defaultAgent = "settings.defaultAgent"
        static let agentAdd = "settings.agents.add"
        static let agentAddName = "settings.agents.add.name"
        static let agentAddEndpoint = "settings.agents.add.endpoint"
        static let agentAddCancel = "settings.agents.add.cancel"
        static let agentAddConfirm = "settings.agents.add.confirm"
        static let agentRemoveConfirm = "settings.agents.remove.confirm"
        static func agentRow(_ id: String) -> String { "settings.agents.row.\(id)" }
        static func agentRemove(_ id: String) -> String { "settings.agents.remove.\(id)" }
        static let actions = "settings.actions"
        static let services = "settings.services"
        static let secrets = "settings.secrets"
        static let builtInActions = "settings.actions.builtIn"
        static let memory = "settings.memory"
        static let memoryEditor = "settings.memoryEditor"
        static let memorySave = "settings.memorySave"
        static let memoryCopy = "settings.memoryCopy"
        static let files = "settings.files"
        static let skills = "settings.skills"
        static let skillSearch = "settings.skills.search"
        static let skillServiceSearch = "settings.skillServices.search"
        static let skillServicesClose = "settings.skillServices.close"
        static let skillCreate = "settings.skillCreate"
        static let skillName = "settings.skillName"
        static let skillDescription = "settings.skillDescription"
        static let skillInstructions = "settings.skillInstructions"
        static let skillSave = "settings.skillSave"
        static let skillAddService = "settings.skillAddService"
        static let skillServicesLoading = "settings.skillServicesLoading"
        static func skillService(_ domain: String) -> String { "settings.skillService.\(domain)" }
        static func skillServiceRemove(_ domain: String) -> String { "settings.skillServiceRemove.\(domain)" }
        static func skillRow(_ name: String) -> String { "settings.skill.\(name)" }
        static func skillShare(_ name: String) -> String { "settings.skillShare.\(name)" }
        static func skillDelete(_ name: String) -> String { "settings.skillDelete.\(name)" }
        static let storeICloud = "settings.storeICloud"
        static let storeStatus = "settings.storeStatus"
        static let activeProfile = "settings.activeProfile"
        static let profileDetail = "settings.profileDetail"
        static let profileSelection = "settings.profileSelection"
        static let profileAdd = "settings.profileAdd"
        static let profileCreate = "settings.profileCreate"
        static let profileOpen = "settings.profileOpen"
        static let profileImport = "settings.profileImport"
        static func profileExport(_ id: String) -> String { "settings.profileExport.\(id)" }
        static func profileRow(_ id: String) -> String { "settings.profile.\(id)" }
        static func profileRename(_ id: String) -> String { "settings.profileRename.\(id)" }
        static func profileMove(_ id: String) -> String { "settings.profileMove.\(id)" }
        static func profileDuplicate(_ id: String) -> String { "settings.profileDuplicate.\(id)" }
        static func profileDelete(_ id: String) -> String { "settings.profileDelete.\(id)" }
        static let server = "settings.server"
        static let discord = "settings.discord"
        static let github = "settings.github"
        static let howItWorks = "settings.howItWorks"
        static let notifications = "settings.notifications"
        static let serverField = "settings.serverField"
        static let serverSync = "settings.serverSync"
        static let serverStatus = "settings.serverStatus"
        static let repositoryAdd = "settings.repositoryAdd"
        static let repositoryURL = "settings.repositoryURL"
        static let repositoryToken = "settings.repositoryToken"
        static let repositoryInstall = "settings.repositoryInstall"
        static let repositoryStatus = "settings.repositoryStatus"
        static func repository(_ id: String) -> String { "settings.repository.\(id)" }
        static func repositoryEnabled(_ id: String) -> String { "settings.repositoryEnabled.\(id)" }
        static func repositoryServiceEnabled(_ id: String, _ service: String) -> String { "settings.repositoryServiceEnabled.\(id).\(service)" }
        static func repositoryFiles(_ id: String) -> String { "settings.repositoryFiles.\(id)" }
        static func repositoryUpdate(_ id: String) -> String { "settings.repositoryUpdate.\(id)" }
        static func repositoryRemove(_ id: String) -> String { "settings.repositoryRemove.\(id)" }
        static let repositoryExport = "settings.repositoryExport"
        static func conflict(_ id: String) -> String { "settings.repositoryConflict.\(id)" }
        static func conflictCandidate(_ id: String, _ repositoryID: String) -> String {
            "settings.repositoryConflict.\(id).\(repositoryID)"
        }
    }

    enum ConversationControls {
        static let toast = "conversation.toast"
        static let openingLoader = "conversation.openingLoader"
        static let more = "conversation.more"
        static let attach = "conversation.attach"
        static let input = "conversation.input"
        static let openWebsite = "conversation.openWebsite"
        static let cancelEdit = "conversation.cancelEdit"
        static let speechHold = "conversation.speechHold"
        static let speechCancel = "conversation.speechCancel"
        static let speechStatus = "conversation.speechStatus"
        static let speechTranscript = "conversation.speechTranscript"
        static let send = "conversation.send"
        static let stop = "conversation.stop"
        static let activity = "conversation.activity"
        static let scrollToBottom = "conversation.scrollToBottom"
        static let openSidebar = "conversation.openSidebar"
        static let delete = "conversation.delete"
        static let export = "conversation.export"
        static let agentPicker = "conversation.agentPicker"
        static let agentStatus = "conversation.agentStatus"
        static let agentStatusVersion = "conversation.agentStatus.version"
        static let modelMenuItem = "conversation.modelMenuItem"
        static let agentMenu = "conversation.agentMenu"
        static let agentAdd = "conversation.agentAdd"
        static func agentOption(_ name: String) -> String { "conversation.agentOption.\(name)" }
        static let agentModelMenu = "conversation.agentModelMenu"
        static let agentFolder = "conversation.agentFolder"
        static let agentRefresh = "conversation.agentRefresh"
        static let modelSetup = "conversation.modelSetup"
        static let modelFreeStart = "conversation.modelFreeStart"
        static let modelAccessNotice = "conversation.modelAccessNotice"
        static let modelRegion = "conversation.modelRegion"
        static let modelProvider = "conversation.modelProvider"
        static func modelProviderOption(_ clientId: String) -> String { "conversation.modelProviderOption.\(clientId)" }
        static let modelSelection = "conversation.modelSelection"
        static let modelSearch = "conversation.modelSearch"
        static let modelThinkingLevel = "conversation.modelThinkingLevel"
        static let modelAuthAPIKey = "conversation.modelAuth.apiKey"
        static let modelAuthOAuth = "conversation.modelAuth.oauth"
        static let modelAuthNone = "conversation.modelAuth.none"
        static let modelAPIProviders = "conversation.modelAPIProviders"
        static let modelSubscriptionProviders = "conversation.modelSubscriptionProviders"
        static let modelCustomProviders = "conversation.modelCustomProviders"
        static let modelClose = "conversation.modelClose"
        static let agentClose = "conversation.agentClose"
        static let canvasClose = "conversation.canvas.close"
        static let sourceClose = "conversation.source.close"
        static let temporaryToggle = "conversation.temporaryToggle"
        static let temporaryEmpty = "conversation.temporaryEmpty"
        static let persistedEmpty = "conversation.persistedEmpty"
        static let followIntent = "conversation.followIntent"
        static func modelOption(_ modelId: String) -> String { "conversation.modelOption.\(modelId)" }
        static func modelThinkingLevelOption(_ effort: String) -> String { "conversation.modelThinkingLevelOption.\(effort)" }
        static func modelKey(_ clientId: String) -> String { "conversation.modelKey.\(clientId)" }
        static func modelKeyLogin(_ clientId: String) -> String { "conversation.modelKeyLogin.\(clientId)" }
        static let modelKeyLoginError = "conversation.modelKeyLoginError"
        static let modelKeyNotice = "conversation.modelKeyNotice"
        static let modelWebsiteAuthStatus = "conversation.modelWebsiteAuthStatus"
        static let modelKeyRemove = "conversation.modelKeyRemove"
        static let mentionLoading = "conversation.mention.loading"

        enum MarkdownFile {
            static let dismiss = "conversation.markdownFile.dismiss"
            static let edit = "conversation.markdownFile.edit"
            static let cancel = "conversation.markdownFile.cancel"
            static let editor = "conversation.markdownFile.editor"
            static let save = "conversation.markdownFile.save"
        }

        enum Children {
            static let chip = "conversation.children"
            static let parent = "conversation.children.parent"
            static func item(_ id: UUID) -> String { "conversation.children.item.\(id.uuidString)" }
            static func open(_ id: UUID) -> String { "conversation.children.open.\(id.uuidString)" }
            static func delete(_ id: UUID) -> String { "conversation.children.delete.\(id.uuidString)" }
        }

        enum BackgroundExecutions {
            static let chip = "conversation.backgroundExecutions"
            static let sheet = "conversation.backgroundExecutions.sheet"
            static let close = "conversation.backgroundExecutions.close"
            static let reviewing = "conversation.backgroundExecutions.reviewing"
            static func item(_ id: String) -> String { "conversation.backgroundExecutions.item.\(id)" }
            static let confirmDelete = "conversation.backgroundExecutions.confirmDelete"
            static func delete(_ id: String) -> String { "conversation.backgroundExecutions.delete.\(id)" }
        }

        enum Usage {
            static let open = "conversation.usage.open"
            static let sheet = "conversation.usage.sheet"
            static let close = "conversation.usage.close"
            static let context = "conversation.usage.context"
            static let totals = "conversation.usage.totals"
            static let layout = "conversation.usage.layout"
            static let layoutUnavailable = "conversation.usage.layoutUnavailable"
            static func layoutCategory(_ id: String) -> String { "conversation.usage.layout.\(id)" }
        }

        enum GitRepository {
            static func chip(_ root: String) -> String { "conversation.gitRepository.\(root)" }
            static func turnChip(_ root: String, blockID: UUID) -> String { "conversation.message.\(blockID.uuidString).gitRepository.\(root)" }
            static let sheet = "conversation.gitRepository.sheet"
            static let path = "conversation.gitRepository.path"
            static func change(_ path: String, commit: String?) -> String {
                commit.map { "conversation.gitRepository.commit.\($0).change.\(path)" } ?? "conversation.gitRepository.change.\(path)"
            }
            static func commit(_ sha: String) -> String { "conversation.gitRepository.commit.\(sha)" }
            static func commitBody(_ sha: String) -> String { "conversation.gitRepository.commit.\(sha).body" }
            static let close = "conversation.gitRepository.close"
            static let remote = "conversation.gitRepository.remote"
            static let branch = "conversation.gitRepository.branch"
            static let error = "conversation.gitRepository.error"
        }

        enum FileItem {
            static let open = "conversation.file.open"
            static let list = "conversation.file.list"
            static let close = "conversation.file.close"
            static func item(_ filename: String) -> String { "conversation.file.item.\(filename)" }
        }

        enum Message {
            static let user = "conversation.message.user"
            static let agent = "conversation.message.agent"
            static let copy = "conversation.message.copy"
            static let share = "conversation.message.share"
            static let branch = "conversation.message.branch"
            static let editQueued = "conversation.message.editQueued"
            static let cancelQueued = "conversation.message.cancelQueued"
            static let contextCompaction = "conversation.contextCompacted"
            static func file(_ fileID: String) -> String { "conversation.message.file.\(fileID)" }
            static func serviceInspector(_ domain: String) -> String { "conversation.message.serviceInspector.\(domain)" }
            static func skill(_ name: String) -> String { "conversation.message.skill.\(name)" }
            static func skillResult(_ id: String, blockID: UUID) -> String { "conversation.message.skillResult.\(blockID.uuidString).\(id)" }
            static func skillDetails(_ id: String) -> String { "conversation.skillDetails.\(id)" }
            static func shoveler(_ blockId: String) -> String { "conversation.message.shoveler.\(blockId)" }
            static let videoPlay = "conversation.message.video.play"
            static let imageOpen = "conversation.message.image.open"
            static let imageClose = "conversation.message.image.close"
            static let imageShare = "conversation.message.image.share"
            static let diagramClose = "conversation.message.diagram.close"
            static let diagramCopy = "conversation.message.diagram.copy"
            static let imageRetry = "conversation.message.image.retry"
        }

        enum Attach {
            static let camera = "conversation.attach.camera"
            static let photos = "conversation.attach.photos"
            static let files = "conversation.attach.files"
            static let services = "conversation.attach.services"
            static let explore = "conversation.attach.explore"
            static let exploreBack = "conversation.attach.exploreBack"
            static let servicesLoading = "conversation.attach.servicesLoading"
            static let search = "conversation.attach.search"
            static let close = "conversation.attach.close"
            static let filter = "conversation.attach.filter"
            static let connectMCP = "conversation.attach.connectMCP"
            static func catalogMCP(_ id: String) -> String { "conversation.attach.catalogMCP.\(id)" }
            static func mcpConnecting(_ id: String) -> String { "conversation.attach.mcpConnecting.\(id)" }
            static func retryMCP(_ id: String) -> String { "conversation.attach.retryMCP.\(id)" }
            static let mcpEndpoint = "conversation.attach.mcpEndpoint"
            static func startConversation(_ domain: String) -> String { "conversation.attach.startConversation.\(domain)" }
            static func service(_ domain: String) -> String { "conversation.attach.service.\(domain)" }
            static func domain(_ domain: String) -> String { "conversation.attach.domain.\(domain)" }
            static func login(_ domain: String) -> String { "conversation.attach.login.\(domain)" }
            static func loginProgress(_ domain: String) -> String { "conversation.attach.loginProgress.\(domain)" }
            static func loginAcknowledge(_ domain: String) -> String { "conversation.attach.loginAcknowledge.\(domain)" }
            static func loginDismiss(_ domain: String) -> String { "conversation.attach.loginDismiss.\(domain)" }
            static func botControl(_ domain: String) -> String { "conversation.attach.botControl.\(domain)" }
            static func botControlExpand(_ domain: String) -> String { "conversation.attach.botControlExpand.\(domain)" }
            static func botControlCancel(_ domain: String) -> String { "conversation.attach.botControlCancel.\(domain)" }
            static func botControlDone(_ domain: String) -> String { "conversation.attach.botControlDone.\(domain)" }
            static func payment(_ domain: String) -> String { "conversation.attach.payment.\(domain)" }
            static func paymentCancel(_ domain: String) -> String { "conversation.attach.paymentCancel.\(domain)" }
            static func paymentDone(_ domain: String) -> String { "conversation.attach.paymentDone.\(domain)" }
            static func signOut(_ domain: String) -> String { "conversation.attach.signOut.\(domain)" }
            static func signOutProgress(_ domain: String) -> String { "conversation.attach.signOutProgress.\(domain)" }
            static func inspectPage(_ domain: String) -> String { "conversation.attach.inspectPage.\(domain)" }
            static func clearWebData(_ domain: String) -> String { "conversation.attach.clearWebData.\(domain)" }
            static func deleteLocalService(_ domain: String) -> String { "conversation.attach.deleteLocalService.\(domain)" }
            static func shareLocalService(_ domain: String) -> String { "conversation.attach.shareLocalService.\(domain)" }
            static func disconnectMCP(_ domain: String) -> String { "conversation.attach.disconnectMCP.\(domain)" }
            static func repository(_ domain: String) -> String { "conversation.attach.repository.\(domain)" }
            static func attach(_ domain: String) -> String { "conversation.attach.attach.\(domain)" }
            static func remove(_ domain: String) -> String { "conversation.attach.remove.\(domain)" }
            static func action(_ id: String) -> String { "conversation.attach.action.\(id)" }
            static func actionApproval(_ id: String) -> String { "conversation.attach.actionApproval.\(id)" }
            static func devicePermission(_ id: String) -> String { "conversation.attach.devicePermission.\(id)" }
        }

        static func servicePill(_ domain: String) -> String { "conversation.servicePill.\(domain)" }
        static func composerAttachment(_ filename: String) -> String { "conversation.composerAttachment.\(filename)" }
        static func mention(_ domain: String) -> String { "conversation.mention.\(domain)" }
        static func skill(_ name: String) -> String { "conversation.skill.\(name)" }
        static func websiteSuggestion(_ site: String) -> String { "conversation.websiteSuggestion.\(site)" }
        static func canvasExpand(_ filename: String) -> String { "conversation.canvas.expand.\(filename)" }

        static func permissionRequest(_ icon: String) -> String { "conversation.permissionRequest.\(icon)" }
        static let permissionArgumentsClose = "conversation.permissionArguments.close"
        static func step(_ icon: String) -> String { "conversation.step.\(icon)" }
        static let permissionAcknowledgement = "conversation.permissionAcknowledgement"
        static let choiceAcknowledgement = "conversation.choiceAcknowledgement"
        static let choiceCustomInput = "conversation.choice.customInput"
        static let choiceCustomSubmit = "conversation.choice.customSubmit"
        static func confirm(_ option: String) -> String { "conversation.confirm.\(option)" }
        static func confirmReceipt(_ option: String) -> String { "conversation.confirm.receipt.\(option)" }
    }

    enum ServiceHandoff {
        static let back = "serviceHandoff.back"
        static let forward = "serviceHandoff.forward"
        static let done = "serviceHandoff.done"
        static let close = "serviceHandoff.close"
    }

    enum ServiceBrowser {
        static let back = "serviceBrowser.back"
        static let forward = "serviceBrowser.forward"
        static let reloadOrStop = "serviceBrowser.reloadOrStop"
        static let share = "serviceBrowser.share"
        static let openInSafari = "serviceBrowser.openInSafari"
        static let close = "serviceBrowser.close"
        static let startPage = "serviceBrowser.startPage"
        static let startPageEmpty = "serviceBrowser.startPageEmpty"
        static func startPageService(_ domain: String) -> String { "serviceBrowser.startPage.\(domain)" }
    }

    enum ServiceInspector {
        static let address = "serviceInspector.address"
        static let open = "serviceInspector.open"
        static let close = "serviceInspector.close"
    }
}

enum A11yLabel {
    static var back: String { L10n.string("Back", comment: "") }
    static var forward: String { L10n.string("Forward", comment: "") }
    static var more: String { L10n.string("More", comment: "") }
    static var send: String { L10n.string("Send", comment: "") }
    static var stop: String { L10n.string("Stop", comment: "") }
    static var addAttachment: String { L10n.string("Add attachment", comment: "") }
    static var newConversation: String { L10n.string("New conversation", comment: "") }
    static var settings: String { L10n.string("Settings", comment: "") }
    static var deleteConversation: String { L10n.string("Delete conversation", comment: "") }
    static var renameConversation: String { L10n.string("Rename conversation", comment: "") }
    static var pin: String { L10n.string("Pin", comment: "") }
    static var unpin: String { L10n.string("Unpin", comment: "") }
    static var services: String { L10n.string("Services", comment: "") }
    static var files: String { L10n.string("Files", comment: "") }
    static var skills: String { L10n.string("Skills", comment: "") }
    static var openSidebar: String { L10n.string("Open conversation history", comment: "") }
    static var resizeSidebar: String { L10n.string("Resize conversation history", comment: "") }
    static var widenSidebar: String { L10n.string("Widen conversation history", comment: "") }
    static var narrowSidebar: String { L10n.string("Narrow conversation history", comment: "") }
    static var search: String { L10n.string("Search", comment: "") }
    static var scrollToBottom: String { L10n.string("Scroll to bottom", comment: "") }
    static var copyMessage: String { L10n.string("Copy message", comment: "") }
    static var shareMessage: String { L10n.string("Share message", comment: "") }
    static var shareFile: String { L10n.string("Share file", comment: "") }
    static var copyCode: String { L10n.string("Copy code", comment: "") }
    static var branchMessage: String { L10n.string("Branch from this reply", comment: "") }

    static func remove(_ name: String) -> String { String(format: L10n.string("Remove %@", comment: ""), name) }
}

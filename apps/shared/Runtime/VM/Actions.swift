import Foundation

nonisolated enum Actions {
    static let conversationStart = "ox.conversation.start"
    static let conversationDelete = "ox.conversation.delete"
    static let conversationSend = "ox.conversation.send"
    static let conversationWait = "ox.conversation.wait"
    static let conversationRead = "ox.conversation.read"
    static let conversationSearch = "ox.conversation.search"
    static let conversationStop = "ox.conversation.stop"
    static let conversationChildren = "ox.conversation.children"
    static let providerDefault = "ox.provider.default"
    static let providerList = "ox.provider.list"
    static let providerGet = "ox.provider.get"
    static let providerModels = "ox.provider.models"
    static let providerGenerate = "ox.provider.generate"
    static let providerValidate = "ox.provider.validate"
    static let providerSave = "ox.provider.save"
    static let providerDelete = "ox.provider.delete"
    static let providerAuthenticate = "ox.provider.authenticate"
    static let providerDeauthenticate = "ox.provider.deauthenticate"
    static let secretList = "ox.secret.list"
    static let secretAdd = "ox.secret.add"
    static let secretDelete = "ox.secret.delete"
    static let appInfo = "ox.app.info"
    static let appProfile = "ox.app.profile"
    static let appProfiles = "ox.app.profiles"
    static let appNotifications = "ox.app.notifications"
    static let appLanguage = "ox.app.language"
    static let appSetLanguage = "ox.app.setLanguage"
    static let appModel = "ox.app.model"
    static let appDefaultModel = "ox.app.defaultModel"
    static let appSetDefaultModel = "ox.app.setDefaultModel"
    static let appAgents = "ox.app.agents"
    static let appSetAgents = "ox.app.setAgents"
    static let appSetModel = "ox.app.setModel"
    static let appActionPolicies = "ox.app.actionPolicies"
    static let appRepositories = "ox.app.repositories"
    static let appLogs = "ox.app.logs"
    static let appRenameConversation = "ox.app.renameConversation"
    static let webSearch = "ox.web.search"
    static let webFetch = "ox.web.fetch"
    static let fsStat = "ox.fs.stat"
    static let fsList = "ox.fs.list"
    static let fsRead = "ox.fs.read"
    static let fsAttach = "ox.fs.attach"
    static let outputRead = "ox.output.read"
    static let fsWrite = "ox.fs.write"
    static let fsEdit = "ox.fs.edit"
    static let fsRm = "ox.fs.rm"
    static let fsMkdir = "ox.fs.mkdir"
    static let fsMove = "ox.fs.move"
    static let fsCopy = "ox.fs.copy"
    static let fsGlob = "ox.fs.glob"
    static let fsGrep = "ox.fs.grep"
    static let visionAnalyze = "ox.vision.analyze"
    static let serviceFind = "ox.service.find"
    static let serviceList = "ox.service.list"
    static let serviceListAttached = "ox.service.listAttached"
    static let serviceInspect = "ox.service.inspect"
    static let serviceCheckAccess = "ox.service.checkAccess"
    static let serviceValidate = "ox.service.validate"
    static let serviceCreate = "ox.service.create"
    static let serviceUpdate = "ox.service.update"
    static let serviceCopy = "ox.service.copy"
    static let serviceDelete = "ox.service.delete"
    static let repositoryConnect = "ox.repository.connect"
    static let repositoryConflicts = "ox.repository.conflicts"
    static let repositoryResolve = "ox.repository.resolve"
    static let repositorySync = "ox.repository.sync"
    static let repositoryEnable = "ox.repository.enable"
    static let repositoryDisconnect = "ox.repository.disconnect"
    static let repositoryExport = "ox.repository.export"
    static let serviceAttach = "ox.service.attach"
    static let serviceShowPage = "ox.service.showPage"
    static let serviceLogin = "ox.service.login"
    static let serviceSignIn = "ox.service.signIn"
    static let serviceSolve = "ox.service.solve"
    static let servicePayment = "ox.service.pay"
    static let serviceDetach = "ox.service.detach"
    static let skillShare = "ox.skill.share"
    static let skillCreate = "ox.skill.create"
    static let skillCopy = "ox.skill.copy"
    static let skillDelete = "ox.skill.delete"
    static let memoryRead = "ox.memory.read"
    static let memoryWrite = "ox.memory.write"
    static let memoryReplaceText = "ox.memory.replaceText"
    static let widgetShoveler = "ox.widget.shoveler"
    static let widgetVideo = "ox.widget.video"
    static let widgetImage = "ox.widget.image"
    static let userChoose = "ox.user.choose"
    static let userInput = "ox.user.input"
    static let userFollow = "ox.user.follow"
    static let userProgress = "ox.user.progress"

    static let builtIn = [
        conversationStart, conversationSend, conversationWait, conversationSearch, conversationStop, conversationChildren,
        conversationDelete, providerDefault, providerList, providerGet, providerModels, providerGenerate, providerValidate, providerSave, providerDelete,
        providerAuthenticate, providerDeauthenticate, secretList, secretAdd, secretDelete,
        appInfo, appProfile, appProfiles, appNotifications, appLanguage, appSetLanguage,
        appModel, appDefaultModel, appSetModel, appSetDefaultModel, appAgents, appSetAgents, appActionPolicies, appRepositories,
        appLogs, appRenameConversation,
        webSearch, webFetch,
        fsStat, fsList, fsRead, fsAttach, fsWrite, fsEdit, fsRm, fsMkdir, fsMove, fsCopy, fsGlob, fsGrep,
        visionAnalyze,
        serviceFind, serviceList, serviceAttach, serviceDetach, serviceListAttached, serviceInspect, serviceCheckAccess, serviceValidate, serviceCreate,
        serviceUpdate, serviceCopy, serviceDelete, repositoryConnect, repositorySync, repositoryEnable, repositoryDisconnect,
        repositoryConflicts, repositoryResolve, repositoryExport,
        serviceShowPage, serviceLogin,
        skillShare,
        memoryRead, memoryWrite, memoryReplaceText,
        userChoose, userInput, userFollow, userProgress,
    ]
    static let retired = [widgetShoveler, widgetVideo, widgetImage, conversationRead, skillCreate, skillCopy, skillDelete, serviceSignIn]

    static func enforced(for function: String) -> String {
        switch function {
        case "ox.conversation.model": appModel
        case "ox.conversation.setModel": appSetModel
        case "ox.conversation.rename": appRenameConversation
        case "ox.repository.list": appRepositories
        case "ox.fs.ls": fsList
        case "ox.fs.find": fsGlob
        case "ox.skill.run": fsRead
        default: function
        }
    }

    static func isAlwaysAllowed(_ function: String) -> Bool {
        function == "ox.provider.schema" || BrowserFunctionCatalog.action(named: function) != nil
    }

    static func browserSite(_ site: String) -> String { "\(BrowserFunctionCatalog.publicNamespace):\(site)" }

    static var browserSiteDefaultPolicy: ActionPolicy {
        #if DEBUG && targetEnvironment(simulator)
        SimEnv.browserSitesAllowed ? .allow : .ask
        #else
        .ask
        #endif
    }

    static func browserSite(of action: String) -> String? {
        let prefix = browserSite("")
        return action.hasPrefix(prefix) ? String(action.dropFirst(prefix.count)) : nil
    }

    static func defaultPolicy(for action: String) -> ActionPolicy {
        guard builtIn.contains(action) else { return .ask }
        let asking = [
            fsRm, providerGenerate, providerSave, providerDeauthenticate, appLogs, appSetAgents, appSetModel, appSetDefaultModel,
            repositoryConnect, repositoryDisconnect,
        ]
        return action.hasSuffix(".delete") || asking.contains(action) ? .ask : .allow
    }

    static func label(for action: String) -> String? {
        if let site = browserSite(of: action) {
            return "Browser: \(site)"
        }
        return switch action {
        case conversationStart: L10n.string("Start conversation")
        case conversationDelete: L10n.string("Delete Conversation")
        case conversationSend: L10n.string("Message a conversation")
        case conversationWait, conversationRead, conversationChildren: L10n.string("Check a conversation")
        case conversationSearch: L10n.string("Search conversations")
        case conversationStop: L10n.string("Stop a conversation")
        case providerDefault: L10n.string("Default model")
        case providerList: L10n.string("List model providers")
        case providerModels: L10n.string("List model providers")
        case providerGenerate: L10n.string("Model")
        case providerGet: L10n.string("View a model provider")
        case providerValidate: L10n.string("Validate a model provider")
        case providerSave: L10n.string("Save a model provider")
        case providerDelete: L10n.string("Delete a model provider")
        case providerAuthenticate: L10n.string("Log in to a model provider")
        case providerDeauthenticate: L10n.string("Sign out of a model provider")
        case secretList: L10n.string("List secrets")
        case secretAdd: L10n.string("Add a secret")
        case secretDelete: L10n.string("Delete a secret")
        case appInfo: L10n.string("App info")
        case appProfile, appProfiles: L10n.string("Profiles")
        case appNotifications: L10n.string("Notifications")
        case appLanguage, appSetLanguage: L10n.string("Language")
        case appModel, appSetModel: L10n.string("Model")
        case appDefaultModel, appSetDefaultModel: L10n.string("Default model")
        case appAgents, appSetAgents: L10n.string("Agents")
        case appActionPolicies: L10n.string("Actions")
        case appRepositories: L10n.string("Repositories")
        case appLogs: L10n.string("Logs")
        case appRenameConversation: L10n.string("Rename conversation")
        case webSearch: L10n.string("Search the web")
        case webFetch: L10n.string("Fetch a web resource")
        case fsStat: L10n.string("Inspect a file")
        case fsList: L10n.string("List files")
        case fsRead, outputRead: L10n.string("Read a file")
        case fsWrite: L10n.string("Write a file")
        case fsEdit: L10n.string("Edit a file")
        case fsRm: L10n.string("Delete a file")
        case fsMkdir, fsMove, fsCopy: L10n.string("Write a file")
        case fsGlob: L10n.string("Find files")
        case fsGrep: L10n.string("Search files")
        case fsAttach: L10n.string("Add attachment")
        case visionAnalyze: L10n.string("Analyze image")
        case serviceFind: L10n.string("Search services")
        case serviceList: L10n.string("Services")
        case serviceListAttached: L10n.string("List attached services")
        case serviceInspect, serviceCheckAccess: L10n.string("Inspect a service")
        case serviceValidate: L10n.string("Validate a service")
        case serviceCreate: L10n.string("Create a service")
        case serviceUpdate: L10n.string("Update a service")
        case serviceCopy: L10n.string("Copy a service to Local")
        case serviceDelete: L10n.string("Delete a service")
        case repositoryConnect: L10n.string("Add Repository")
        case repositoryConflicts: L10n.string("Conflicts")
        case repositoryResolve: L10n.string("Choose")
        case repositorySync: L10n.string("Sync")
        case repositoryExport: L10n.string("Export Local Repository")
        case repositoryEnable: L10n.string("Repositories")
        case repositoryDisconnect: L10n.string("Remove Repository")
        case serviceAttach: L10n.string("Attach a service")
        case serviceShowPage: L10n.string("Show page")
        case serviceLogin: L10n.string("Service login")
        case serviceSolve: L10n.string("Service verification")
        case servicePayment: L10n.string("Service checkout")
        case serviceDetach: L10n.string("Detach a service")
        case skillShare: L10n.string("Add to Local Repository")
        case skillCreate: L10n.string("Create a skill")
        case skillCopy: L10n.string("Copy a skill")
        case skillDelete: L10n.string("Delete a skill")
        case memoryRead: L10n.string("Read memory")
        case memoryWrite, memoryReplaceText: L10n.string("Update memory")
        case widgetShoveler: L10n.string("Display cards")
        case widgetVideo: L10n.string("Display video")
        case widgetImage: L10n.string("Display image")
        case userChoose: L10n.string("Ask a question")
        case userInput: L10n.string("Ask for details")
        case userFollow: L10n.string("Suggest next steps")
        case userProgress: L10n.string("Report progress")
        default: nil
        }
    }

}

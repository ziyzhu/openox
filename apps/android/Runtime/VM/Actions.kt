package ai.openox.ox.runtime.vm

import ai.openox.ox.platform.models.L10n
import ai.openox.ox.runtime.services.ActionPolicy

object Actions {
    const val conversationStart = "ox.conversation.start"
    const val conversationDelete = "ox.conversation.delete"
    const val conversationSend = "ox.conversation.send"
    const val conversationWait = "ox.conversation.wait"
    const val conversationRead = "ox.conversation.read"
    const val conversationSearch = "ox.conversation.search"
    const val conversationStop = "ox.conversation.stop"
    const val conversationChildren = "ox.conversation.children"
    const val providerDefault = "ox.provider.default"
    const val providerList = "ox.provider.list"
    const val providerGet = "ox.provider.get"
    const val providerModels = "ox.provider.models"
    const val providerGenerate = "ox.provider.generate"
    const val providerValidate = "ox.provider.validate"
    const val providerSave = "ox.provider.save"
    const val providerDelete = "ox.provider.delete"
    const val providerAuthenticate = "ox.provider.authenticate"
    const val providerDeauthenticate = "ox.provider.deauthenticate"
    const val secretList = "ox.secret.list"
    const val secretAdd = "ox.secret.add"
    const val secretDelete = "ox.secret.delete"
    const val appInfo = "ox.app.info"
    const val appProfile = "ox.app.profile"
    const val appProfiles = "ox.app.profiles"
    const val appNotifications = "ox.app.notifications"
    const val appLanguage = "ox.app.language"
    const val appSetLanguage = "ox.app.setLanguage"
    const val appModel = "ox.app.model"
    const val appDefaultModel = "ox.app.defaultModel"
    const val appSetDefaultModel = "ox.app.setDefaultModel"
    const val appAgents = "ox.app.agents"
    const val appSetAgents = "ox.app.setAgents"
    const val appSetModel = "ox.app.setModel"
    const val appActionPolicies = "ox.app.actionPolicies"
    const val appRepositories = "ox.app.repositories"
    const val appLogs = "ox.app.logs"
    const val appRenameConversation = "ox.app.renameConversation"
    const val webSearch = "ox.web.search"
    const val webFetch = "ox.web.fetch"
    const val fsStat = "ox.fs.stat"
    const val fsList = "ox.fs.list"
    const val fsRead = "ox.fs.read"
    const val fsAttach = "ox.fs.attach"
    const val outputRead = "ox.output.read"
    const val fsWrite = "ox.fs.write"
    const val fsEdit = "ox.fs.edit"
    const val fsRm = "ox.fs.rm"
    const val fsMkdir = "ox.fs.mkdir"
    const val fsMove = "ox.fs.move"
    const val fsCopy = "ox.fs.copy"
    const val fsGlob = "ox.fs.glob"
    const val fsGrep = "ox.fs.grep"
    const val visionAnalyze = "ox.vision.analyze"
    const val serviceFind = "ox.service.find"
    const val serviceList = "ox.service.list"
    const val serviceListAttached = "ox.service.listAttached"
    const val serviceInspect = "ox.service.inspect"
    const val serviceCheckAccess = "ox.service.checkAccess"
    const val serviceValidate = "ox.service.validate"
    const val serviceCreate = "ox.service.create"
    const val serviceUpdate = "ox.service.update"
    const val serviceCopy = "ox.service.copy"
    const val serviceDelete = "ox.service.delete"
    const val repositoryConnect = "ox.repository.connect"
    const val repositoryConflicts = "ox.repository.conflicts"
    const val repositoryResolve = "ox.repository.resolve"
    const val repositorySync = "ox.repository.sync"
    const val repositoryEnable = "ox.repository.enable"
    const val repositoryDisconnect = "ox.repository.disconnect"
    const val repositoryExport = "ox.repository.export"
    const val serviceAttach = "ox.service.attach"
    const val serviceShowPage = "ox.service.showPage"
    const val serviceLogin = "ox.service.signIn"
    const val serviceSolve = "ox.service.solve"
    const val servicePayment = "ox.service.pay"
    const val serviceDetach = "ox.service.detach"
    const val skillShare = "ox.skill.share"
    const val skillCreate = "ox.skill.create"
    const val skillCopy = "ox.skill.copy"
    const val skillDelete = "ox.skill.delete"
    const val scheduleCreate = "ox.schedule.create"
    const val scheduleList = "ox.schedule.list"
    const val scheduleDelete = "ox.schedule.delete"
    const val scheduleEnable = "ox.schedule.enable"
    const val scheduleComplete = "ox.schedule.complete"
    const val scheduleRun = "ox.schedule.run"
    const val memoryRead = "ox.memory.read"
    const val memoryWrite = "ox.memory.write"
    const val memoryReplaceText = "ox.memory.replaceText"
    const val widgetShoveler = "ox.widget.shoveler"
    const val widgetVideo = "ox.widget.video"
    const val widgetImage = "ox.widget.image"
    const val userChoose = "ox.user.choose"
    const val userInput = "ox.user.input"
    const val userFollow = "ox.user.follow"
    const val userProgress = "ox.user.progress"

    val builtIn = listOf(
        conversationStart, conversationSend, conversationWait, conversationSearch, conversationStop, conversationChildren, conversationDelete,
        providerDefault, providerList, providerGet, providerModels, providerGenerate, providerValidate, providerSave, providerDelete,
        providerAuthenticate, providerDeauthenticate, secretList, secretAdd, secretDelete, appInfo, appProfile, appProfiles, appNotifications,
        appLanguage, appSetLanguage, appModel, appDefaultModel, appSetModel, appSetDefaultModel, appAgents, appSetAgents, appActionPolicies,
        appRepositories, appLogs, appRenameConversation, webSearch, webFetch, fsStat, fsList, fsRead, fsAttach, fsWrite, fsEdit, fsRm, fsMkdir,
        fsMove, fsCopy, fsGlob, fsGrep, visionAnalyze, serviceFind, serviceList, serviceAttach, serviceDetach, serviceListAttached, serviceInspect,
        serviceCheckAccess, serviceValidate, serviceCreate, serviceUpdate, serviceCopy, serviceDelete, repositoryConnect, repositorySync,
        repositoryEnable, repositoryDisconnect, repositoryConflicts, repositoryResolve, repositoryExport, serviceShowPage, serviceLogin, skillShare,
        scheduleCreate, scheduleList, scheduleDelete, scheduleEnable, scheduleRun, scheduleComplete, memoryRead, memoryWrite, memoryReplaceText,
        userChoose, userInput, userFollow, userProgress,
    )
    val retired = listOf(widgetShoveler, widgetVideo, widgetImage, conversationRead, skillCreate, skillCopy, skillDelete)

    const val BROWSER_NAMESPACE = "ox.web.browser"

    fun browserSite(site: String) = "$BROWSER_NAMESPACE:$site"

    fun browserSiteOf(action: String): String? = action.takeIf { it.startsWith(browserSite("")) }?.removePrefix(browserSite(""))

    fun defaultPolicy(action: String): ActionPolicy {
        if (action !in builtIn) return ActionPolicy.Ask
        val asking = listOf(fsRm, providerGenerate, providerDeauthenticate, appLogs, appSetAgents, repositoryConnect, repositoryDisconnect, scheduleCreate, scheduleEnable, scheduleRun)
        return if (action.endsWith(".delete") || action in asking) ActionPolicy.Ask else ActionPolicy.Allow
    }

    fun label(action: String): String? {
        browserSiteOf(action)?.let { return "Browser: $it" }
        return when (action) {
            conversationStart -> L10n.string("Start conversation")
            conversationDelete -> L10n.string("Delete Conversation")
            conversationSend -> L10n.string("Message a conversation")
            conversationWait, conversationRead, conversationChildren -> L10n.string("Check a conversation")
            conversationSearch -> L10n.string("Search conversations")
            conversationStop -> L10n.string("Stop a conversation")
            providerDefault -> L10n.string("Default model")
            providerList -> L10n.string("List model providers")
            providerModels -> L10n.string("List model providers")
            providerGenerate -> L10n.string("Model")
            providerGet -> L10n.string("View a model provider")
            providerValidate -> L10n.string("Validate a model provider")
            providerSave -> L10n.string("Save a model provider")
            providerDelete -> L10n.string("Delete a model provider")
            providerAuthenticate -> L10n.string("Log in to a model provider")
            providerDeauthenticate -> L10n.string("Sign out of a model provider")
            secretList -> L10n.string("List secrets")
            secretAdd -> L10n.string("Add a secret")
            secretDelete -> L10n.string("Delete a secret")
            appInfo -> L10n.string("App info")
            appProfile, appProfiles -> L10n.string("Profiles")
            appNotifications -> L10n.string("Notifications")
            appLanguage, appSetLanguage -> L10n.string("Language")
            appModel, appSetModel -> L10n.string("Model")
            appDefaultModel, appSetDefaultModel -> L10n.string("Default model")
            appAgents, appSetAgents -> L10n.string("Agents")
            appActionPolicies -> L10n.string("Actions")
            appRepositories -> L10n.string("Repositories")
            appLogs -> L10n.string("Logs")
            appRenameConversation -> L10n.string("Rename conversation")
            webSearch -> L10n.string("Search the web")
            webFetch -> L10n.string("Fetch a web resource")
            fsStat -> L10n.string("Inspect a file")
            fsList -> L10n.string("List files")
            fsRead, outputRead -> L10n.string("Read a file")
            fsWrite -> L10n.string("Write a file")
            fsEdit -> L10n.string("Edit a file")
            fsRm -> L10n.string("Delete a file")
            fsMkdir, fsMove, fsCopy -> L10n.string("Write a file")
            fsGlob -> L10n.string("Find files")
            fsGrep -> L10n.string("Search files")
            fsAttach -> L10n.string("Add attachment")
            visionAnalyze -> L10n.string("Analyze image")
            serviceFind -> L10n.string("Search services")
            serviceList -> L10n.string("Services")
            serviceListAttached -> L10n.string("List attached services")
            serviceInspect, serviceCheckAccess -> L10n.string("Inspect a service")
            serviceValidate -> L10n.string("Validate a service")
            serviceCreate -> L10n.string("Create a service")
            serviceUpdate -> L10n.string("Update a service")
            serviceCopy -> L10n.string("Copy a service to Local")
            serviceDelete -> L10n.string("Delete a service")
            repositoryConnect -> L10n.string("Add Repository")
            repositoryConflicts -> L10n.string("Conflicts")
            repositoryResolve -> L10n.string("Choose")
            repositorySync -> L10n.string("Sync")
            repositoryExport -> L10n.string("Export Local Repository")
            repositoryEnable -> L10n.string("Repositories")
            repositoryDisconnect -> L10n.string("Remove Repository")
            serviceAttach -> L10n.string("Attach a service")
            serviceShowPage -> L10n.string("Show page")
            serviceLogin -> L10n.string("Service login")
            serviceSolve -> L10n.string("Service verification")
            servicePayment -> L10n.string("Service checkout")
            serviceDetach -> L10n.string("Detach a service")
            skillShare -> L10n.string("Add to Local Repository")
            skillCreate -> L10n.string("Create a skill")
            skillCopy -> L10n.string("Copy a skill")
            skillDelete -> L10n.string("Delete a skill")
            scheduleComplete -> L10n.string("Complete this schedule")
            scheduleCreate -> L10n.string("Create a schedule")
            scheduleList -> L10n.string("List schedules")
            scheduleDelete -> L10n.string("Delete a schedule")
            scheduleEnable -> L10n.string("Change a schedule")
            scheduleRun -> L10n.string("Run a schedule")
            memoryRead -> L10n.string("Read memory")
            memoryWrite, memoryReplaceText -> L10n.string("Update memory")
            widgetShoveler -> L10n.string("Display cards")
            widgetVideo -> L10n.string("Display video")
            widgetImage -> L10n.string("Display image")
            userChoose -> L10n.string("Ask a question")
            userInput -> L10n.string("Ask for details")
            userFollow -> L10n.string("Suggest next steps")
            userProgress -> L10n.string("Report progress")
            else -> null
        }
    }
}

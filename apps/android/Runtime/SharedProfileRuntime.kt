package ai.openox.ox.runtime

import ai.openox.ox.BuildConfig
import ai.openox.ox.android.remote.HostError
import ai.openox.ox.android.remote.HostLink
import ai.openox.ox.diagnostics.LogFile
import ai.openox.ox.diagnostics.OxLog
import ai.openox.ox.runtime.agent.llm.ModelRequest
import ai.openox.ox.runtime.agent.llm.ModelTransports
import ai.openox.ox.runtime.agent.llm.providers.MockModel
import ai.openox.ox.runtime.agent.llm.providers.chatgpt.ChatGptFailure
import ai.openox.ox.runtime.conversations.enqueueSystemEvent
import ai.openox.ox.runtime.conversations.OxTools
import ai.openox.ox.runtime.credentials.Secret
import ai.openox.ox.runtime.credentials.SecretFunctions
import ai.openox.ox.runtime.conversations.UserFunctions
import ai.openox.ox.runtime.conversations.UserInputForm
import ai.openox.ox.runtime.conversations.ask
import ai.openox.ox.runtime.conversations.identifier
import ai.openox.ox.runtime.conversations.reference
import ai.openox.ox.runtime.conversations.conversationFunction
import ai.openox.ox.runtime.conversations.approves
import ai.openox.ox.runtime.files.importAttachment
import ai.openox.ox.runtime.conversations.exportFile
import ai.openox.ox.runtime.files.fileMedia
import ai.openox.ox.runtime.files.serviceFileBackend
import ai.openox.ox.runtime.files.hasServiceFiles
import ai.openox.ox.runtime.skills.shareSkillToLocal
import ai.openox.ox.runtime.conversations.providerCredential
import ai.openox.ox.runtime.conversations.requireApproval
import ai.openox.ox.runtime.conversations.create
import ai.openox.ox.runtime.conversations.load
import ai.openox.ox.runtime.conversations.save
import ai.openox.ox.runtime.durable.AgentDatabase
import ai.openox.ox.runtime.durable.AgentRuntime
import ai.openox.ox.runtime.durable.AgentRuntimeException
import ai.openox.ox.runtime.durable.DurableFileStore
import ai.openox.ox.runtime.durable.native
import ai.openox.ox.runtime.files.ProfileFiles
import ai.openox.ox.runtime.modelproviders.ModelDefinition
import ai.openox.ox.runtime.modelproviders.ModelProviders
import ai.openox.ox.runtime.modelproviders.ProviderDefinition
import ai.openox.ox.runtime.modelproviders.ProviderEntry
import ai.openox.ox.runtime.modelproviders.ProviderFunctions
import ai.openox.ox.runtime.modelproviders.WireProtocol
import ai.openox.ox.runtime.profile.Profile
import ai.openox.ox.runtime.profile.ProfileIO
import ai.openox.ox.runtime.rpc.FileDownload
import ai.openox.ox.runtime.rpc.serve
import ai.openox.ox.runtime.services.ServiceBundle
import ai.openox.ox.runtime.services.ServiceIcons
import ai.openox.ox.runtime.services.ServiceTools
import ai.openox.ox.runtime.services.check
import ai.openox.ox.runtime.services.presentAPIServiceLogin
import ai.openox.ox.runtime.services.searchPage
import ai.openox.ox.runtime.services.Services
import ai.openox.ox.runtime.services.native.DeviceFolderStore
import ai.openox.ox.runtime.services.string
import ai.openox.ox.runtime.services.web.BrowserPages
import ai.openox.ox.runtime.services.web.WebSearch
import ai.openox.ox.runtime.services.web.publicweb.WebFetch
import ai.openox.ox.runtime.skills.SkillsMount
import ai.openox.ox.runtime.skills.commitSkillFiles
import ai.openox.ox.runtime.services.ActionApproval
import ai.openox.ox.runtime.services.repository.MountedRepositoryStore
import ai.openox.ox.runtime.services.repository.OxRepositories
import ai.openox.ox.runtime.services.mcp.McpServices
import ai.openox.ox.runtime.services.ApiServices
import ai.openox.ox.runtime.conversations.providerChoosesAccount
import ai.openox.ox.runtime.conversations.providerSignIn
import ai.openox.ox.runtime.services.mcp.RemoteMCPOAuth
import ai.openox.ox.runtime.services.ServicePreferences
import ai.openox.ox.runtime.credentials.ProviderKeys
import ai.openox.ox.runtime.services.repository.Repository
import ai.openox.ox.runtime.credentials.RepositoryTokenStore
import ai.openox.ox.runtime.credentials.SecretInputs
import ai.openox.ox.runtime.services.repository.mountedRepositoryRoot
import ai.openox.ox.runtime.services.ActionPolicies
import ai.openox.ox.runtime.vm.Actions
import ai.openox.ox.runtime.skills.Skills
import ai.openox.ox.platform.Device
import ai.openox.ox.platform.models.AppLocale
import ai.openox.ox.platform.models.L10n
import ai.openox.ox.platform.models.AppRegion
import ai.openox.ox.platform.models.AppStateStore
import ai.openox.ox.platform.models.ConnectionAccess
import ai.openox.ox.runtime.storage.AppStoragePaths
import ai.openox.ox.runtime.storage.ProfileMigrator
import ai.openox.ox.runtime.storage.StorageMigrator
import ai.openox.ox.runtime.vm.ToolCatalog
import ai.openox.ox.runtime.canvas.HTMLView
import androidx.core.content.edit
import android.content.Context
import java.io.File
import java.time.Instant
import java.util.UUID
import kotlin.time.Duration
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.async
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.update
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.add
import kotlinx.serialization.json.addJsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.longOrNull
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonArray
import kotlinx.serialization.json.putJsonObject
import ai.openox.ox.runtime.conversations.detachForTermination

class LocalHost private constructor(context: Context) : HostLink {
    internal sealed interface Run {
        data object Idle : Run
        class Active(val job: Job) : Run
    }
    internal sealed interface Ending {
        data object Stopped : Ending
        data class Failed(val message: String, val kind: ai.openox.ox.runtime.agent.llm.LLMFailureKind? = null) : Ending
    }
    internal class Prompt(
        val id: String,
        val text: String,
        val answer: CompletableDeferred<String>,
        val options: List<String>,
        val allowsCustomAnswer: Boolean = false,
        val form: UserInputForm? = null,
        val approval: Boolean = false,
    ) {
        fun accepts(value: String): Boolean = when (form) {
            null -> value in options || (allowsCustomAnswer && value.isNotBlank() && value.length <= MAX_ANSWER)
            else -> value == CANCELLED || form.values(value) != null
        }
    }
    internal data class FollowIntent(val label: String, val message: String)
    internal data class Choice(val providerId: String, val modelId: String, val effort: String? = null) {
        /** Either Mock model, which runs on device without a provider entry. */
        val isMock: Boolean get() = providerId == MockModel.ID
    }
    internal class Session(val number: Int) {
        var history: ai.openox.ox.runtime.conversations.ConversationHistory = ai.openox.ox.runtime.conversations.ConversationHistory.Complete
        var historyMessageCount = 0
        var historyDocument: ai.openox.ox.runtime.conversations.ConversationDocument? = null
        var messages: List<JsonObject> = emptyList()
        internal var statusChanged: () -> Unit = {}
        private var streaming = false
        var live: JsonObject? = null
            set(value) {
                field = value
                val next = (value?.get("content") as? JsonArray).orEmpty().any { (it as? JsonObject)?.get("type") == JsonPrimitive("text") && it["text"] != JsonPrimitive("") }
                if (next != streaming) {
                    streaming = next
                    statusChanged()
                }
            }
        var streamed: JsonObject? = null
        var interrupted: JsonObject? = null
        var run: Run = Run.Idle
            set(value) {
                val changed = field !== value
                field = value
                if (changed) statusChanged()
            }
        var ending: Ending? = null
            set(value) {
                val changed = field !== value
                field = value
                if (changed) statusChanged()
            }
        val queue = ai.openox.ox.runtime.conversations.ConversationSubmissionQueue()
        var prompt: Prompt? = null
            set(value) {
                val changed = field !== value
                field = value
                if (changed) statusChanged()
            }
        var followIntents: List<FollowIntent> = emptyList()
        var progress: List<Pair<Int, String>> = emptyList()
        /** Stored ox.native.turn annotations that decorate the projected turns, as iOS DurableConversationProjection annotations. */
        var annotations: List<ai.openox.ox.runtime.conversations.Turn> = emptyList()
        var parent: Int? = null
        var titled = false
        var children: List<Int> = emptyList()
        var loaded = false
        var choice = MOCK
        var remoteAgent: ai.openox.ox.runtime.agent.connection.RemoteAgentBinding? = null
        /** A model change requested during a reply, applied when it settles, as iOS ModelSelectionChange. */
        var modelChange: ai.openox.ox.runtime.conversations.ModelSelectionChange? = null
        val running: Boolean get() = run is Run.Active
    }
    internal val application = context.applicationContext.also {
        ai.openox.ox.runtime.services.web.ModelServiceContract.install(it.assets.open("agent/standard-service-actions.json").bufferedReader().use { reader -> reader.readText() })
    }
    private val legacyPreferences = application.getSharedPreferences("agent", Context.MODE_PRIVATE)
    internal val serial = Dispatchers.Default.limitedParallelism(1)
    internal val scope = CoroutineScope(SupervisorJob() + serial)
    private val listRevision = MutableStateFlow(0L)
    val conversationListChanges: StateFlow<Long> = listRevision
    internal fun conversationListChanged() = listRevision.update { it + 1 }
    internal val sessions: MutableMap<Int, Session> = object : LinkedHashMap<Int, Session>() {
        override fun put(key: Int, value: Session): Session? {
            value.statusChanged = ::conversationListChanged
            return super.put(key, value).also { conversationListChanged() }
        }

        override fun remove(key: Int): Session? = super.remove(key)?.also { conversationListChanged() }
    }
    internal var active: Int? = null
    internal val providers by lazy { ModelProviders.get(application).also { it.catalogFile = File(activeProfile.stateRoot, "providers.json") } }
    internal val transports by lazy { ModelTransports(providers.http) }
    internal val remoteAgents by lazy { ai.openox.ox.runtime.agent.connection.RemoteAgentDirectory(File(activeProfile.stateRoot, "remote-agents.json"), providers.http) }
    internal val paths = AppStoragePaths(application).also {
        LogFile.activate(it.logs)
        L10n.install(context)
        StorageMigrator.migrateApp(it, legacyPreferences)
    }
    internal val appState = AppStateStore.get(paths)
    internal val profileId: String = appState.value.activeProfileID ?: UUID.randomUUID().toString().uppercase().also { id ->
        appState.update { it.copy(activeProfileID = id) }
    }
    internal val preferences = application.getSharedPreferences("agent-$profileId", Context.MODE_PRIVATE).also { scoped ->
        if (!legacyPreferences.getBoolean("profilePreferencesMigrated", false)) {
            scoped.edit(commit = true) {
                legacyPreferences.all.forEach { (key, value) ->
                    if (key.startsWith("model.") && value is String) putString(key, value)
                    if (key.startsWith("services.") && value is Set<*>) putStringSet(key, value.filterIsInstance<String>().toSet())
                }
            }
            legacyPreferences.edit(commit = true) { putBoolean("profilePreferencesMigrated", true) }
        }
    }
    internal val connectionAccess = ConnectionAccess(paths, profileId)
    internal val activeProfile: Profile = ai.openox.ox.runtime.profile.ProfileStore.profiles(paths).firstOrNull { it.id == profileId } ?: ProfileIO.create(paths, profileId)
    internal val profileRoot: File get() = activeProfile.root
    internal val fileStore = DurableFileStore(activeProfile.root, activeProfile.stateRoot, paths.trash)
    internal val runtime = AgentRuntime(
        bundle = { application.assets.open("agent/harness.js").bufferedReader().use { it.readText() } },
        database = AgentDatabase(File(activeProfile.stateRoot, "state.sqlite")),
    ) { method, params, stream -> if (method == "files") fileStore.perform(params) else withContext(serial) { native(method, params, stream) } }
    internal val bundle by lazy { ServiceBundle.install(application) }
    internal val skills by lazy { Skills(File(bundle, "skills"), File(profileRoot, "skills")) { repository.catalog.skills } }
    internal val downloads = java.util.concurrent.ConcurrentHashMap<String, FileDownload>()
    internal val actionPolicies by lazy { ActionPolicies(File(activeProfile.stateRoot, "policy.json")) }
    internal val approvals by lazy { ActionApproval(actionPolicies) }

    internal fun profile(): Profile {
        val pending = File(paths.pendingRenames, activeProfile.id).takeIf { it.isFile }?.readText()?.trim()
        return if (pending.isNullOrEmpty()) activeProfile else activeProfile.copy(name = pending)
    }
    internal val folders by lazy { DeviceFolderStore(application, paths.deviceFolderGrants) }
    internal val repository by lazy {
        Repository(
            bundledRoot = bundle,
            repositoriesRoot = File(profileRoot, "repositories"),
            configurationFile = File(activeProfile.stateRoot, "service-repositories.json"),
            repositoryStaging = File(application.filesDir, "RepositoryStaging/$profileId"),
            mounted = MountedRepositoryStore(File(paths.configuration, "mounted-repositories.json")),
            mountedRoot = { grantId, relativePath -> mountedRepositoryRoot(grantId, relativePath) },
        ).also { runCatching { it.prepareStorage() }.onFailure { error -> OxLog.error("repository.prepare.failed", error) } }
    }
    internal val repositoryFunctions by lazy {
        OxRepositories(
            repository = repository,
            oneTimeSecret = { conversation, key, serviceID -> SecretInputs.entry(key)?.takeIf { it.scope == conversation && it.serviceID == serviceID }?.value },
            tokens = RepositoryTokenStore(application, profileId),
            writeExport = { conversation, name, bytes ->
                importAttachment(sessions.getOrPut(conversation) { Session(conversation) }, name, bytes)
            },
            changed = {},
        )
    }
    internal val files by lazy {
        ProfileFiles(
            profileRoot, File(application.cacheDir, "agent-tmp"),
            bundle, File(profileRoot, AppStoragePaths.LOCAL_REPOSITORY), { repository.fileRoots }, File(profileRoot, "skills"), folders, profileId,
        ).also { files ->
            files.hasServiceFiles = { conversation -> hasServiceFiles(conversation) }
            files.serviceFiles = { conversation, operation, path, arguments, requested -> serviceFileBackend(conversation, operation, path, arguments, requested) }
            val app = ai.openox.ox.runtime.files.AppFiles(this)
            files.appFiles = { conversation, operation, path, params, requestedOperation, requestedPath ->
                try {
                    app.perform(conversation, operation, path, params, requestedOperation, requestedPath)
                } catch (error: ai.openox.ox.runtime.vm.OxFunctionError) {
                    buildJsonObject { putJsonObject("error") { put("code", if (error.code == "permission_denied") "permission_denied" else "invalid"); put("message", error.message) } }
                } catch (error: IllegalStateException) {
                    buildJsonObject { putJsonObject("error") { put("code", "invalid"); put("message", error.message ?: "App file operation failed") } }
                }
            }
        }
    }
    internal val icons by lazy { ServiceIcons(File(application.cacheDir, "service-icons"), providers.http) }
    internal val serviceCatalog by lazy {
        Services(repository, { AppLocale.get(application).serviceLocale(AppRegion.get(application).region.value) }, File(activeProfile.stateRoot, "services.json")) { asset("service-validation.js") }
    }
    internal val services by lazy {
        ServiceTools(
            pages = BrowserPages.get(application).also { pages ->
                pages.downloads.publish = { conversation, fileName, mimeType, bytes -> exportFile(conversation, fileName, mimeType, bytes) }
            },
            services = serviceCatalog,
            preferences = preferences,
            runtime = { ai.openox.ox.runtime.services.web.ServiceActionRuntime.also { it.install(asset("service-runtime.js")) }.library },
            approver = { conversation, action, prompt, defaultPolicy, args ->
                HTMLView.live[conversation]?.approves(action, prompt, args, defaultPolicy) ?: approves(conversation, action, prompt, args, defaultPolicy)
            },
            exportFile = { conversation, filename, mimeType, bytes -> exportFile(conversation, filename, mimeType, bytes) },
            scratch = { conversation -> files.scratchFolder(conversation) },
            mcp = McpServices(
                repository = repository,
                oauth = RemoteMCPOAuth(ProviderKeys(application, "mcp-oauth"), providers.http) { authorize, redirect ->
                    ai.openox.ox.runtime.services.OAuthWebLogin.present(application, authorize, redirect)
                },
                http = providers.http,
                names = { runCatching { ServicePreferences.load(File(activeProfile.stateRoot, "services.json")).names }.getOrDefault(emptyMap()) },
                locale = { AppLocale.get(application).serviceLocale(AppRegion.get(application).region.value) },
            ),
            apis = ApiServices(
                repository = repository,
                keys = ProviderKeys(application, "api-credentials-$profileId"),
                http = providers.http,
                names = { runCatching { ServicePreferences.load(File(activeProfile.stateRoot, "services.json")).names }.getOrDefault(emptyMap()) },
                login = { conversation, service -> presentAPIServiceLogin(conversation, service, (service.manifest["name"] as? JsonPrimitive)?.contentOrNull ?: service.domain) },
                validate = { manifest, source -> serviceCatalog.check(manifest, source) },
            ),
            natives = ai.openox.ox.runtime.services.native.NativeServiceOperations(
                context = application,
                repository = repository,
                locale = { AppLocale.get(application).serviceLocale(AppRegion.get(application).region.value) },
                choose = { conversation, body, options ->
                    val canvas = HTMLView.live[conversation]
                    if (canvas != null) canvas.choose(body, options) else ask(conversation, body, options, allowsCustomAnswer = false)
                },
            ),
            readFile = { conversation, path ->
                val resolved = (runtime.command(buildJsonObject {
                    put("action", "filesystemValidate")
                    put("profileID", profileId)
                    put("reference", reference(conversation))
                    put("operation", "read")
                    put("arguments", buildJsonObject {
                        put("path", path)
                        put("purpose", "Read MCP input")
                    })
                }) as? JsonObject)?.get("path")?.let { (it as? JsonPrimitive)?.contentOrNull } ?: path
                fileMedia(conversation, resolved).third
            },
            resumeAgent = { conversation, event, source -> enqueueSystemEvent(conversation, event, source) },
            saveFiles = { conversation, outputs ->
                HTMLView.live[conversation]?.receiveFiles(outputs)
                    ?: outputs.map { file -> exportFile(conversation, file.suggestedFilename, file.mimeType, file.data) ?: file.suggestedFilename }
            },
        )
    }
    internal val secrets by lazy { Secret(application, File(paths.profileConfiguration(profileId), "secrets.json")) }
    internal val redactions = java.util.concurrent.ConcurrentHashMap<Int, MutableSet<String>>()
    internal val catalog = scope.async(start = CoroutineStart.LAZY) {
        ai.openox.ox.runtime.agent.ModelPromptRenderer.install(application.assets)
        ai.openox.ox.runtime.services.web.WebsitePublicSuffixList.install(application.assets)
        ToolCatalog.load(application.assets)
    }
    internal val tools = scope.async(start = CoroutineStart.LAZY) {
        OxTools(
            catalog = catalog.await(),
            files = files,
            web = WebFetch(providers.http) { asset("web-extraction.js") },
            filesystem = { capability, operation, arguments ->
                runtime.command(buildJsonObject {
                    put("action", "filesystem")
                    put("profileID", profileId)
                    put("capability", capability)
                    put("operation", operation)
                    put("arguments", arguments)
                    put("fileMounts", files.mounts(capability))
                })
            },
            validateFiles = { conversation, operation, arguments ->
                runtime.command(buildJsonObject {
                    put("action", "filesystemValidate")
                    put("profileID", profileId)
                    put("reference", reference(conversation))
                    put("operation", operation)
                    put("arguments", arguments)
                }) as? JsonObject ?: arguments
            },
            rename = { conversation, title ->
                withContext(serial) { save(sessions.getOrPut(conversation) { Session(conversation) }) { put("title", title) } }
                true
            },
            services = services,
            skills = SkillsMount(
                skills = skills,
                commit = { writes, removes -> commitSkillFiles(writes, removes) },
            ),
            secrets = SecretFunctions(
                secrets = secrets,
                ask = { conversation, prompt, options -> ask(conversation, prompt, options, allowsCustomAnswer = false) },
                redact = { conversation, values -> redactions.getOrPut(conversation) { java.util.concurrent.ConcurrentHashMap.newKeySet() } += values.filter { it.length >= 4 } },
            ),
            redactions = redactions,
            conversations = { conversation, name, arguments -> conversationFunction(conversation, name, arguments) },
            providerFunctions = ProviderFunctions(
                providers = providers,
                transports = transports,
                approve = { conversation, prompt -> approves(conversation, Actions.providerDeauthenticate, prompt) },
                credential = { conversation, entry -> providerCredential(conversation, entry) },
                signIn = { conversation, entry -> providerSignIn(conversation, entry) },
                chooseAccount = { conversation, entry -> providerChoosesAccount(conversation, entry) },
            ),
            requireApproval = { conversation, action, args, purpose -> requireApproval(conversation, action, args, purpose) },
            repositories = repositoryFunctions,
            media = { conversation, path -> fileMedia(conversation, path) },
            shareSkill = { name -> shareSkillToLocal(name) },
            search = WebSearch { conversation, domain, query, limit, cursor -> services.searchPage(conversation, domain, query, limit, cursor) },
            user = UserFunctions(
                ask = { conversation, body, options -> ask(conversation, body, options, allowsCustomAnswer = true) },
                form = { conversation, request -> ask(conversation, request.body, listOf(CANCELLED), allowsCustomAnswer = false, form = request)?.takeIf { it != CANCELLED } },
                secrets = secrets,
                follow = { conversation, intents -> withContext(serial) { sessions[conversation]?.followIntents = intents } },
                progress = { conversation, message ->
                    withContext(serial) { sessions[conversation]?.let { it.progress = it.progress + ((it.messages.size + 1) to message) } }
                },
            ),
        )
    }
    internal val profile = scope.async(start = CoroutineStart.LAZY) {
        if (!File(activeProfile.stateRoot, "state.sqlite").isFile) ProfileMigrator.createFreshProfile(activeProfile, paths) { asset("harness.js") }
        runtime.command(buildJsonObject {
            put("action", "open")
            put("profileID", profileId)
            put("fileBacked", true)
            put("physicalFiles", true)
            put("publicFiles", true)
            put("conversationSearch", true)
        })
        OxLog.info("localHost.opened", "profile" to profileId)
    }
    override val generation = 1
    internal val server = ProfileServer(this, loopback = BuildConfig.DEBUG).apply {
        allowsConnections = connectionAccess.allowsConnections
        connectionAccess.onChange = { allowsConnections = connectionAccess.allowsConnections }
    }
    var allowsConnections: Boolean
        get() = connectionAccess.allowsConnections
        set(value) {
            connectionAccess.allowsConnections = value
        }
    override suspend fun request(method: String, params: JsonObject, timeout: Duration): JsonElement = serve(method, params, fromApp = true)

    internal suspend fun requestFromNetwork(method: String, params: JsonObject): JsonElement = serve(method, params, fromApp = false)
    override fun close() {
        OxLog.info("localHost.detached")
    }

    internal fun shutdown(): Job {
        server.close()
        return scope.launch {
            sessions.values.forEach { detachForTermination(it) }
            if (profile.isCompleted && !profile.isCancelled) runCatching { runtime.command(buildJsonObject { put("action", "close") }) }
            runtime.close()
            OxLog.info("localHost.closed")
            scope.cancel()
        }
    }
    internal fun asset(name: String) = application.assets.open("agent/$name").bufferedReader().use { it.readText() }
    internal fun JsonObject.text(key: String): String? = (this[key] as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull
    internal fun JsonObject?.text(): String =
        (this?.get("content") as? JsonArray).orEmpty().mapNotNull { (it as? JsonObject)?.takeIf { block -> block.text("type") == "text" }?.text("text") }.joinToString("")
    internal companion object {
        @Volatile
        private var instance: LocalHost? = null

        fun get(context: Context): LocalHost = instance ?: synchronized(this) {
            instance ?: LocalHost(context.applicationContext.also(Device::attach)).also { instance = it }
        }

        suspend fun switchProfile(context: Context, id: String): LocalHost {
            val paths = AppStoragePaths(context)
            require(ai.openox.ox.runtime.profile.ProfileStore.profiles(paths).any { it.id == id })
            instance?.shutdown()?.join()
            synchronized(this) {
                AppStateStore.get(paths).update { it.copy(activeProfileID = id) }
                instance = null
            }
            OxLog.info("StorageRoot.switchProfile", "profile" to id)
            return get(context)
        }

        fun shared(context: Context): LocalHost? {
            val endpoint = context.getSharedPreferences("host", Context.MODE_PRIVATE).getString("endpoint", null)
            return if (endpoint == "ox-local://device") get(context) else null
        }

        val MOCK = Choice(MockModel.ID, MockModel.ID)
        const val LIST_PAGE = 100
        const val SETTLE_POLL_MS = 250L
        const val MOCK_TOKENS = 32_768
        const val TITLE_LENGTH = 60
        const val FAILURE_LENGTH = 200
        val FILE_ROOTS = ai.openox.ox.runtime.files.VirtualFileSystem.hostRoots + listOf("mounts", "app", "services")
        const val MAX_ANSWER = 2_000
        const val CANCELLED = "Cancelled"
        const val METHOD_NOT_FOUND = -32601
        const val INVALID_PARAMS = -32602
        const val INTERNAL_ERROR = -32603
    }
}

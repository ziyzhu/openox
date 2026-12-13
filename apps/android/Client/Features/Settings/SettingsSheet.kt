package ai.openox.ox.client.features.settings

import ai.openox.ox.BuildConfig
import ai.openox.ox.platform.models.AppLocale
import ai.openox.ox.R
import ai.openox.ox.android.Platform
import ai.openox.ox.android.remote.FolderGrantRow
import ai.openox.ox.android.remote.ListFolderGrantsResult
import ai.openox.ox.android.remote.HostClient
import ai.openox.ox.android.remote.LogRow
import ai.openox.ox.android.remote.ProfileRow
import ai.openox.ox.android.remote.RepositoryRow
import ai.openox.ox.android.remote.ServiceRow
import ai.openox.ox.client.HostState
import ai.openox.ox.client.OxLinks
import ai.openox.ox.client.ProvidersState
import ai.openox.ox.client.features.providers.ModelSheet
import ai.openox.ox.client.features.providers.ProvidersSheet
import ai.openox.ox.client.features.profile.ProfileCreationSheet
import ai.openox.ox.client.ui.ChipButton
import ai.openox.ox.client.ui.RowDivider
import ai.openox.ox.platform.Device
import ai.openox.ox.runtime.agent.connection.RemoteAgentDirectory
import ai.openox.ox.runtime.profile.Profile
import ai.openox.ox.runtime.profile.ProfileStore
import ai.openox.ox.runtime.storage.AppStoragePaths
import androidx.compose.material.icons.outlined.Folder
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import ai.openox.ox.client.ui.ChipStyle
import ai.openox.ox.client.ui.LoadingRow
import ai.openox.ox.client.ui.LocalOxColors
import ai.openox.ox.client.ui.MessageRow
import ai.openox.ox.client.ui.Outlined
import ai.openox.ox.client.ui.OxSheet
import ai.openox.ox.client.ui.OxSpacing
import ai.openox.ox.client.ui.SearchField
import ai.openox.ox.client.ui.SettingsGroup
import ai.openox.ox.client.ui.SettingsRow
import ai.openox.ox.client.ui.SettingsScaffold
import ai.openox.ox.client.ui.TextDialog
import ai.openox.ox.diagnostics.OxLog
import ai.openox.ox.platform.models.HostEndpoint
import ai.openox.ox.runtime.modelproviders.ModelProviders
import ai.openox.ox.runtime.services.Services
import ai.openox.ox.runtime.services.string
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.input.TextFieldState
import androidx.compose.foundation.text.input.rememberTextFieldState
import androidx.compose.foundation.text.input.setTextAndPlaceCursorAtEnd
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.outlined.Article
import androidx.compose.material.icons.filled.Check
import androidx.compose.material.icons.outlined.Add
import androidx.compose.material.icons.outlined.Code
import androidx.compose.material.icons.outlined.Forum
import androidx.compose.material.icons.outlined.GridView
import androidx.compose.material.icons.outlined.Language
import androidx.compose.material.icons.outlined.Hub
import androidx.compose.material.icons.outlined.Inventory2
import androidx.compose.material.icons.outlined.IosShare
import androidx.compose.material.icons.outlined.Lan
import androidx.compose.material.icons.outlined.SettingsRemote
import androidx.compose.material.icons.outlined.Notifications
import androidx.compose.material.icons.outlined.Palette
import androidx.compose.material.icons.outlined.PhoneIphone
import androidx.compose.material.icons.outlined.Tune
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalUriHandler
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.pluralStringResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import androidx.lifecycle.ViewModel
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.lifecycle.viewModelScope
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.receiveAsFlow
import kotlinx.coroutines.launch

@Composable
fun LogsPage(model: SettingsViewModel, onBack: () -> Unit) {
    val logs by model.logs.collectAsStateWithLifecycle()
    var level by rememberSaveable { mutableStateOf<String?>(null) }
    val search = rememberTextFieldState()
    val query = search.text.toString()
    LaunchedEffect(level, query) { model.loadLogs(level, query) }
    SettingsScaffold(stringResource(R.string.logs), "settings.logsPage", onBack = onBack, scroll = false) {
        SearchField(search, stringResource(R.string.search_logs), "settings.logs.search", inset = 0.dp, fill = MaterialTheme.colorScheme.surface)
        Row(Modifier.horizontalScroll(rememberScrollState()), horizontalArrangement = Arrangement.spacedBy(OxSpacing.sm)) {
            listOf(null, "error", "warning", "info", "debug").forEach { option ->
                ChipButton(option ?: stringResource(R.string.all), "settings.logs.level.${option ?: "all"}",
                    style = if (option == level) ChipStyle.Primary else ChipStyle.Secondary) { level = option }
            }
        }
        when (val state = logs) {
            Loadable.Loading -> LoadingRow()
            is Loadable.Failed -> MessageRow(state.message)
            is Loadable.Loaded -> LazyColumn(
                modifier = Modifier.fillMaxWidth().weight(1f).background(MaterialTheme.colorScheme.surface, RoundedCornerShape(24.dp)),
                contentPadding = PaddingValues(vertical = OxSpacing.sm),
            ) {
                items(state.value.rows, key = { it.seq }) { row ->
                    Column(Modifier.fillMaxWidth().padding(horizontal = OxSpacing.lg, vertical = OxSpacing.sm)) {
                        Text("${row.time.substringAfter('T').take(12)} · ${row.level} · ${row.category}", style = MaterialTheme.typography.labelMedium,
                            color = if (row.level == "error") MaterialTheme.colorScheme.error else LocalOxColors.current.secondary)
                        Text(row.message, style = MaterialTheme.typography.bodySmall.copy(fontFamily = FontFamily.Monospace))
                    }
                }
                if (state.value.cursor != null) item {
                    Box(Modifier.fillMaxWidth().padding(OxSpacing.md)) {
                        ChipButton(stringResource(R.string.load_more), "settings.logs.more", Modifier.size(width = 160.dp, height = 44.dp), onClick = model::moreLogs)
                    }
                }
            }
        }
    }
}

enum class Appearance(val key: String, val label: Int) { System("system", R.string.appearance_system), Light("light", R.string.appearance_light), Dark("dark", R.string.appearance_dark) }

data class SettingsEnvironment(
    val host: HostState,
    val providers: ProvidersState,
    val services: List<ServiceRow>,
    val appearance: Appearance,
    val onAppearance: (Appearance) -> Unit,
    val onChangeHost: () -> Unit,
    val allowsConnections: Boolean? = null,
    val onAllowsConnections: (Boolean) -> Unit = {},
    val onProvidersChanged: () -> Unit,
    val onOpen: (SettingsPage) -> Unit,
    val onClose: () -> Unit,
    val localProfileID: String? = null,
    val onOpenProfile: (String) -> Unit = {},
    val onSwitchProfile: suspend (String) -> Unit = {},
)

sealed interface SettingsPage {
    data object Profile : SettingsPage
    data object Memory : SettingsPage
    data object Files : SettingsPage
    data object Skills : SettingsPage
    data object Services : SettingsPage
    data object Repositories : SettingsPage
    data object Logs : SettingsPage
    data object Permissions : SettingsPage
    data object Secrets : SettingsPage
    data object Notifications : SettingsPage
}

@Composable
fun SettingsScreen(model: SettingsViewModel, environment: SettingsEnvironment, platform: Platform) {
    val profile by model.profile.collectAsStateWithLifecycle()
    val repositories by model.repositories.collectAsStateWithLifecycle()
    var choosingAppearance by remember { mutableStateOf(false) }
    var choosingLanguage by remember { mutableStateOf(false) }
    var choosingProviders by remember { mutableStateOf(false) }
    var choosingDefault by remember { mutableStateOf(false) }
    val context = LocalContext.current
    val appLocale = remember { AppLocale.get(context) }
    var language by remember { mutableStateOf(appLocale.language) }
    val local = (environment.host as? HostState.Connected)?.endpoint is HostEndpoint.Local
    val uri = LocalUriHandler.current
    LaunchedEffect(model) {
        if (model.supports("profile.inspect")) model.loadProfile()
        if (model.supports("repositories.list")) model.loadRepositories()
    }
    LaunchedEffect(model) { model.messages.collect { platform.toast(it) } }
    SettingsScaffold(stringResource(R.string.settings), "settings", onClose = environment.onClose) {
        if (environment.localProfileID != null) ProfilesSection(environment.localProfileID, environment.onOpenProfile, environment.onSwitchProfile)
        else if (model.supports("profile.inspect")) SettingsGroup(stringResource(R.string.profiles)) {
            when (val state = profile) {
                Loadable.Loading -> LoadingRow()
                is Loadable.Failed -> MessageRow(state.message)
                is Loadable.Loaded -> SettingsRow(
                    icon = Icons.Outlined.PhoneIphone,
                    title = state.value.name,
                    subtitle = locationLabel(state.value),
                    tag = "settings.activeProfile",
                ) { environment.onOpen(SettingsPage.Profile) }
            }
        }
        SettingsGroup(stringResource(R.string.models)) {
            SettingsRow(Icons.Outlined.Tune, stringResource(R.string.default_model), value = (environment.providers as? ProvidersState.Loaded)?.defaultModel?.name ?: "—",
                tag = "settings.defaultModel", chevron = local, onClick = if (local) ({ choosingDefault = true }) else null)
            if (local) SettingsRow(Icons.Outlined.Hub, stringResource(R.string.providers), tag = "settings.providers") { choosingProviders = true }
        }
        SettingsGroup(stringResource(R.string.connections)) {
            SettingsRow(Icons.Outlined.GridView, stringResource(R.string.services), value = environment.services.size.toString(), tag = "settings.services") { environment.onOpen(SettingsPage.Services) }
            if (model.supports("repositories.list")) {
                val enabled = (repositories as? Loadable.Loaded)?.value?.count { it.enabled }
                SettingsRow(Icons.Outlined.Inventory2, stringResource(R.string.repositories), value = enabled?.let { pluralStringResource(R.plurals.repositories_enabled, it, it) },
                    tag = "settings.repositories") { environment.onOpen(SettingsPage.Repositories) }
            }
        }
        SettingsGroup(stringResource(R.string.ox_host)) {
            val host = environment.host
            SettingsRow(Icons.Outlined.Lan, (host as? HostState.Connected)?.description?.implementation?.let { "${it.name} ${it.version}" } ?: stringResource(R.string.ox_host),
                subtitle = when (host) {
                    is HostState.Connected -> if (host.endpoint is HostEndpoint.Local) stringResource(R.string.host_local_name) else host.endpoint.url
                    is HostState.Connecting -> host.endpoint.url
                    is HostState.Failed -> host.message
                    HostState.NotConfigured -> null
                }, tag = "settings.host", chevron = false, onClick = null)
            environment.allowsConnections?.let { allowed ->
                SettingsRow(Icons.Outlined.SettingsRemote, stringResource(R.string.allow_connections), subtitle = stringResource(R.string.allow_connections_detail),
                    tag = "settings.profile.allowConnections", chevron = false,
                    trailing = { Switch(checked = allowed, onCheckedChange = null) }) { environment.onAllowsConnections(!allowed) }
            }
            SettingsRow(Icons.Outlined.Hub, stringResource(R.string.host_change), tag = "settings.host.change", tint = MaterialTheme.colorScheme.primary, chevron = false, onClick = environment.onChangeHost)
        }
        SettingsGroup(stringResource(R.string.app)) {
            if (local) SettingsRow(Icons.Outlined.Language, stringResource(R.string.language), value = language.displayName, tag = "settings.language") { choosingLanguage = true }
            SettingsRow(Icons.Outlined.Palette, stringResource(R.string.appearance), value = stringResource(environment.appearance.label), tag = "settings.appearance") { choosingAppearance = true }
            SettingsRow(Icons.Outlined.Notifications, stringResource(R.string.notifications), tag = "settings.notifications") { environment.onOpen(SettingsPage.Notifications) }
            if (model.supports("logs.list")) {
                SettingsRow(Icons.AutoMirrored.Outlined.Article, stringResource(R.string.logs), tag = "settings.logs") { environment.onOpen(SettingsPage.Logs) }
            }
            SettingsRow(Icons.Outlined.IosShare, stringResource(R.string.app_logs_share), tag = "settings.appLogs", chevron = false) { platform.shareLogs() }
        }
        SettingsGroup(stringResource(R.string.community)) {
            SettingsRow(Icons.Outlined.Forum, "Discord", tag = "settings.discord", chevron = false) { uri.openUri(OxLinks.discord) }
            SettingsRow(Icons.Outlined.Code, "GitHub", tag = "settings.github", chevron = false) { uri.openUri(OxLinks.github) }
        }
        Text(
            stringResource(R.string.app_version, BuildConfig.VERSION_NAME, BuildConfig.VERSION_CODE),
            style = MaterialTheme.typography.bodySmall,
            color = LocalOxColors.current.muted,
            textAlign = TextAlign.Center,
            modifier = Modifier.fillMaxWidth().padding(vertical = OxSpacing.lg).testTag("settings.appVersion"),
        )
    }
    if (choosingProviders) ProvidersSheet(platform, environment.onProvidersChanged) { choosingProviders = false }
    if (choosingDefault) {
        ModelSheet(
            environment.providers, (environment.providers as? ProvidersState.Loaded)?.defaultModel, onLoad = {},
            onChoose = { chosen ->
                ModelProviders.get(context).defaultModel = chosen.providerId to chosen.modelId
                environment.onProvidersChanged()
                choosingDefault = false
            },
            onDismiss = { choosingDefault = false },
            title = stringResource(R.string.default_model),
            onSetUp = {
                choosingDefault = false
                choosingProviders = true
            },
        )
    }
    if (choosingLanguage) {
        OxSheet({ choosingLanguage = false }, stringResource(R.string.language), "settings.languageSheet") {
            Column(Modifier.navigationBarsPadding().padding(bottom = OxSpacing.xl)) {
                AppLocale.Language.entries.forEach { option ->
                    Row(
                        modifier = Modifier.fillMaxWidth().clickable {
                            runCatching { appLocale.setLanguage(option) }
                                .onSuccess { language = option }
                                .onFailure { platform.error(it.message ?: "Could not change the language") }
                            choosingLanguage = false
                        }.padding(horizontal = OxSpacing.xl, vertical = 14.dp).testTag("settings.language.${option.raw}"),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        Text(if (option == AppLocale.Language.System) stringResource(R.string.appearance_system) else option.displayName, style = MaterialTheme.typography.bodyLarge, modifier = Modifier.weight(1f))
                        if (option == language) Icon(Icons.Filled.Check, null, tint = MaterialTheme.colorScheme.primary)
                    }
                }
            }
        }
    }
    if (choosingAppearance) {
        OxSheet({ choosingAppearance = false }, stringResource(R.string.appearance), "settings.appearanceSheet") {
            Column(Modifier.navigationBarsPadding().padding(bottom = OxSpacing.xl)) {
                Appearance.entries.forEach { option ->
                    Row(
                        modifier = Modifier.fillMaxWidth().clickable { environment.onAppearance(option); choosingAppearance = false }
                            .padding(horizontal = OxSpacing.xl, vertical = 14.dp).testTag("settings.appearance.${option.key}"),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        Text(stringResource(option.label), style = MaterialTheme.typography.bodyLarge, modifier = Modifier.weight(1f))
                        if (option == environment.appearance) Icon(Icons.Filled.Check, null, tint = MaterialTheme.colorScheme.primary)
                    }
                }
            }
        }
    }
}

@Composable
private fun ProfilesSection(activeID: String, onOpen: (String) -> Unit, switchProfile: suspend (String) -> Unit) {
    val context = LocalContext.current
    var creatingProfile by remember { mutableStateOf(false) }
    var profiles by remember { mutableStateOf<List<Profile>>(emptyList()) }
    var agentNames by remember { mutableStateOf<Map<String, String?>>(emptyMap()) }
    LaunchedEffect(activeID, creatingProfile) {
        withContext(Dispatchers.IO) {
            profiles = ProfileStore.profiles(AppStoragePaths(context))
            agentNames = profiles.associate { it.id to RemoteAgentDirectory.defaultAgentName(it.stateRoot) }
        }
    }
    Column(verticalArrangement = Arrangement.spacedBy(OxSpacing.sm)) {
        SettingsGroup(stringResource(R.string.profiles)) {
            profiles.forEachIndexed { index, profile ->
                if (index > 0) RowDivider()
                SettingsRow(
                    icon = if (profile.location == Profile.Location.Local) Icons.Outlined.PhoneIphone else Icons.Outlined.Folder,
                    title = profile.name,
                    subtitle = agentNames[profile.id] ?: Device.localAgentName,
                    tag = if (profile.id == activeID) "settings.activeProfile" else "settings.profile.${profile.id}",
                    trailing = if (profile.id == activeID) ({ Icon(Icons.Filled.Check, stringResource(R.string.option_selected), tint = MaterialTheme.colorScheme.primary) }) else null,
                ) { onOpen(profile.id) }
            }
            if (profiles.isNotEmpty()) RowDivider()
            SettingsRow(Icons.Outlined.Add, stringResource(R.string.profile_add), tag = "settings.profileAdd", tint = MaterialTheme.colorScheme.primary, chevron = false) { creatingProfile = true }
        }
        Text(stringResource(R.string.profiles_footer), style = MaterialTheme.typography.bodySmall, color = LocalOxColors.current.secondary, modifier = Modifier.padding(horizontal = 20.dp))
    }
    if (creatingProfile) ProfileCreationSheet(switchProfile) { creatingProfile = false }
}

@Composable
fun locationLabel(profile: ProfileRow): String = when (profile.location) {
    "local" -> stringResource(R.string.location_local)
    "iCloud", "icloud" -> stringResource(R.string.location_icloud)
    else -> stringResource(R.string.location_external)
}

sealed interface Loadable<out T> {
    data object Loading : Loadable<Nothing>
    data class Loaded<T>(val value: T) : Loadable<T>
    data class Failed(val message: String) : Loadable<Nothing>
}

data class MemoryDraft(val saved: String)

data class LogPage(val rows: List<LogRow>, val cursor: String?, val level: String?, val query: String)

class SettingsViewModel(private val client: HostClient) : ViewModel() {
    private val _profile = MutableStateFlow<Loadable<ProfileRow>>(Loadable.Loading)
    val profile: StateFlow<Loadable<ProfileRow>> = _profile.asStateFlow()

    private val _memory = MutableStateFlow<Loadable<MemoryDraft>>(Loadable.Loading)
    val memory: StateFlow<Loadable<MemoryDraft>> = _memory.asStateFlow()

    val memoryText = TextFieldState()

    private val _folders = MutableStateFlow<Loadable<ListFolderGrantsResult>>(Loadable.Loading)
    val folders: StateFlow<Loadable<ListFolderGrantsResult>> = _folders.asStateFlow()

    private val _repositories = MutableStateFlow<Loadable<List<RepositoryRow>>>(Loadable.Loading)
    val repositories: StateFlow<Loadable<List<RepositoryRow>>> = _repositories.asStateFlow()

    private val _logs = MutableStateFlow<Loadable<LogPage>>(Loadable.Loading)
    val logs: StateFlow<Loadable<LogPage>> = _logs.asStateFlow()

    private val _messages = Channel<String>(Channel.BUFFERED)
    val messages = _messages.receiveAsFlow()

    fun supports(method: String) = client.supports(method)

    fun loadProfile() = load(_profile, "profile.inspect") { client.inspectProfile().profile }

    fun renameProfile(name: String) = act("profile.update") {
        _profile.value = Loadable.Loaded(client.updateProfile(name = name).profile)
    }

    fun loadMemory() = load(_memory, "profile.inspect") {
        val text = client.inspectProfile().memory.orEmpty()
        memoryText.setTextAndPlaceCursorAtEnd(text)
        MemoryDraft(text)
    }

    fun saveMemory() {
        val draft = (_memory.value as? Loadable.Loaded)?.value ?: return
        val text = memoryText.text.toString()
        if (text == draft.saved) return
        act("profile.update.memory") {
            client.updateProfile(memory = text)
            _memory.value = Loadable.Loaded(draft.copy(saved = text))
            _messages.send("saved")
        }
    }

    fun loadFolders() = load(_folders, "files.list") { client.listFolders() }

    fun mountFolder() = act("files.mount") {
        client.mountFolder()
        _folders.value = Loadable.Loaded(client.listFolders())
    }

    fun assign(folder: FolderGrantRow) = act("files.assign") {
        client.assignFolder(folder.id)
        _folders.value = Loadable.Loaded(client.listFolders())
    }

    fun unmount(folder: FolderGrantRow) = act("files.unmount") {
        client.unmountFolder(folder.id)
        _folders.value = Loadable.Loaded(client.listFolders())
    }

    fun loadRepositories() = load(_repositories, "repositories.list") { client.listRepositories() }

    fun loadLogs(level: String?, query: String) = load(_logs, "logs.list") {
        val page = client.logs(LOG_PAGE, null, level, query.ifBlank { null })
        LogPage(page.logs, page.nextCursor, level, query)
    }

    fun moreLogs() {
        val current = (_logs.value as? Loadable.Loaded)?.value ?: return
        val cursor = current.cursor ?: return
        act("logs.list.more") {
            val page = client.logs(LOG_PAGE, cursor, current.level, current.query.ifBlank { null })
            _logs.value = Loadable.Loaded(current.copy(rows = current.rows + page.logs, cursor = page.nextCursor))
        }
    }

    private fun <T> load(target: MutableStateFlow<Loadable<T>>, event: String, fetch: suspend () -> T) {
        if (target.value !is Loadable.Loaded) target.value = Loadable.Loading
        viewModelScope.launch {
            target.value = try {
                Loadable.Loaded(fetch())
            } catch (error: CancellationException) {
                throw error
            } catch (error: Exception) {
                OxLog.warning("$event.failed", error)
                Loadable.Failed(error.message ?: "Could not load")
            }
        }
    }

    private fun act(event: String, action: suspend () -> Unit) {
        viewModelScope.launch {
            try {
                action()
                OxLog.info(event)
            } catch (error: CancellationException) {
                throw error
            } catch (error: Exception) {
                OxLog.warning("$event.failed", error)
                _messages.send(error.message ?: "Something went wrong")
            }
        }
    }

    private companion object {
        const val LOG_PAGE = 200
    }
}

package ai.openox.ox.client.features.conversation

import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.runtime.snapshotFlow
import androidx.compose.foundation.clickable
import ai.openox.ox.client.features.services.LocalServiceLogin

import ai.openox.ox.R
import ai.openox.ox.runtime.conversations.number
import ai.openox.ox.platform.rememberHaptics
import ai.openox.ox.platform.Haptics
import ai.openox.ox.android.Platform
import ai.openox.ox.android.remote.ConversationSnapshot
import ai.openox.ox.android.remote.ConversationView
import ai.openox.ox.android.remote.FollowIntent
import ai.openox.ox.android.remote.HostClient
import ai.openox.ox.android.remote.HostError
import ai.openox.ox.android.remote.PendingPrompt
import ai.openox.ox.android.remote.QueuedMessage
import ai.openox.ox.android.remote.SendOutcome
import ai.openox.ox.android.remote.ServiceRow
import ai.openox.ox.android.remote.SkillRow
import ai.openox.ox.android.remote.TurnEnding
import ai.openox.ox.android.remote.Upload
import ai.openox.ox.client.ProvidersState
import ai.openox.ox.client.automation.ClientAutomation
import androidx.compose.ui.window.DialogProperties
import androidx.compose.ui.window.Dialog
import ai.openox.ox.client.features.services.ServiceDetailPrimaryAction
import ai.openox.ox.client.features.services.ServiceDetailView
import ai.openox.ox.client.features.files.id
import ai.openox.ox.client.features.files.FileZoomPreview
import ai.openox.ox.client.features.files.FilePreviewPresentation
import ai.openox.ox.client.features.files.FileActions
import ai.openox.ox.client.features.services.LocalServiceRows
import ai.openox.ox.client.features.providers.AgentPickerSheet
import ai.openox.ox.client.features.providers.AgentSelection
import ai.openox.ox.client.features.providers.ProvidersSheet
import ai.openox.ox.client.ui.ChipButton
import ai.openox.ox.client.ui.ChipStyle
import ai.openox.ox.client.ui.ConfirmDialog
import ai.openox.ox.client.ui.GlassCircleButton
import ai.openox.ox.client.ui.LocalOxColors
import ai.openox.ox.client.ui.NoticeToast
import ai.openox.ox.client.ui.OxSpacing
import ai.openox.ox.client.ui.TextDialog
import ai.openox.ox.client.ui.Toast
import ai.openox.ox.diagnostics.OxLog
import ai.openox.ox.runtime.services.string
import android.os.SystemClock
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.core.Spring
import androidx.compose.animation.core.spring
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.scaleIn
import androidx.compose.animation.scaleOut
import androidx.compose.foundation.background
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.text.input.TextFieldState
import androidx.compose.foundation.text.input.clearText
import androidx.compose.foundation.text.input.setTextAndPlaceCursorAtEnd
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.KeyboardArrowDown
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.derivedStateOf
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.layout.onSizeChanged
import androidx.compose.ui.layout.onGloballyPositioned
import androidx.compose.ui.layout.positionInRoot
import androidx.compose.ui.layout.boundsInRoot
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.animation.core.Animatable
import kotlinx.coroutines.coroutineScope
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.ViewModel
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.lifecycle.repeatOnLifecycle
import androidx.lifecycle.viewModelScope
import kotlin.time.Duration.Companion.milliseconds
import kotlin.time.Duration.Companion.seconds
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.collectLatest
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.filterIsInstance
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.flow.receiveAsFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull
import ai.openox.ox.runtime.agent.connection.RemoteAgentDirectory

data class ChatEnvironment(
    val providers: ProvidersState,
    val skills: List<SkillRow>,
    val services: List<ServiceRow>,
    val loadProviders: () -> Unit,
    val loadServices: () -> Unit,
    val onProvidersChanged: (() -> Unit)?,
    val onOpenSidebar: () -> Unit,
    val onOpenConversation: (String) -> Unit,
    val onNewConversation: () -> Unit,
    val onConversationChanged: (String?) -> Unit,
    val agents: RemoteAgentDirectory? = null,
)

@Composable
fun ChatScreen(model: ChatViewModel, environment: ChatEnvironment, platform: Platform) {
    val state by model.state.collectAsStateWithLifecycle()
    val attachments by model.attachments.collectAsStateWithLifecycle()
    val haptics = rememberHaptics()
    val focusManager = LocalFocusManager.current
    var steps by remember { mutableStateOf<TranscriptItem.Thinking?>(null) }
    var choosingModel by remember { mutableStateOf(false) }
    var choosingServices by remember { mutableStateOf(false) }
    var viewingService by remember { mutableStateOf<String?>(null) }
    var settingUpProviders by remember { mutableStateOf(false) }
    val attached = remember(state.services, environment.services) {
        state.services.map { domain -> environment.services.firstOrNull { it.domain == domain } ?: ServiceRow(domain = domain, title = domain, phase = "", signIn = "") }
    }
    LaunchedEffect(state.services.isNotEmpty()) {
        if (state.services.isNotEmpty() && environment.services.isEmpty()) environment.loadServices()
    }
    var confirmDelete by remember { mutableStateOf(false) }
    var showingUsage by remember { mutableStateOf(false) }
    var showingFiles by remember { mutableStateOf(false) }
    var previewing by remember { mutableStateOf<FileZoomPreview?>(null) }
    var openRepository by remember { mutableStateOf<String?>(null) }
    val repositories = remember(state.repositories, state.workingDirectory) {
        ConversationRepositories(state.repositories, state.workingDirectory) { root -> openRepository = root }.takeIf { model.capabilities.repositories }
    }
    var confirmBranch by remember { mutableStateOf<TranscriptItem.AgentContent?>(null) }
    var renaming by remember { mutableStateOf(false) }
    val defaultModel = (environment.providers as? ProvidersState.Loaded)?.defaultModel

    val lifecycle = LocalLifecycleOwner.current.lifecycle
    LaunchedEffect(model, lifecycle) { lifecycle.repeatOnLifecycle(Lifecycle.State.STARTED) { model.observe() } }
    LaunchedEffect(defaultModel) { model.offerDefaultModel(defaultModel) }
    LaunchedEffect(state.conversationId) { environment.onConversationChanged(state.conversationId) }
    DisposableEffect(model) {
        ClientAutomation.composer = model.composer
        onDispose { if (ClientAutomation.composer === model.composer) ClientAutomation.composer = null }
    }
    DisposableEffect(model, state.editing != null) {
        val setter: ((String) -> Unit)? = if (state.editing != null) model::updateDraft else null
        ClientAutomation.setEditDraft = setter
        onDispose { if (ClientAutomation.setEditDraft === setter) ClientAutomation.setEditDraft = null }
    }
    val reviewContext = androidx.compose.ui.platform.LocalContext.current
    val userTurns = state.items.count { it is TranscriptItem.UserText || it is TranscriptItem.UserSkill }
    LaunchedEffect(state.conversationId, userTurns) {
        val id = state.conversationId ?: return@LaunchedEffect
        if (userTurns >= 1) ai.openox.ox.platform.ConversationReview.recordStart(reviewContext, id)
    }
    // Ask for a Play review at conversation milestones once the first reply settles, as iOS ConversationPage.reviewRequestMilestone.
    val reviewMilestone = if (state.phase.isActive || state.pendingPrompt != null || state.queued.isNotEmpty() || state.notice != null || state.turnEnding != null || state.editing != null) null
    else ai.openox.ox.platform.ConversationReview.eligibleMilestone(
        reviewContext, state.conversationId,
        turns = if (userTurns == 1 && state.items.any { it is TranscriptItem.AgentContent }) 2 else 0,
        completed = state.items.lastOrNull() is TranscriptItem.AgentContent,
    )
    LaunchedEffect(reviewMilestone) {
        val milestone = reviewMilestone ?: return@LaunchedEffect
        val activity = reviewContext as? android.app.Activity ?: return@LaunchedEffect
        if (!ai.openox.ox.platform.ConversationReview.recordAttempt(reviewContext, milestone)) return@LaunchedEffect
        val manager = com.google.android.play.core.review.ReviewManagerFactory.create(reviewContext)
        manager.requestReviewFlow().addOnCompleteListener { request ->
            if (request.isSuccessful) manager.launchReviewFlow(activity, request.result)
            else OxLog.warning("conversationReview.unavailable", "milestone" to milestone)
        }
    }
    LaunchedEffect(model) {
        model.events.collect { event ->
            when (event) {
                is ChatEvent.Open -> environment.onOpenConversation(event.conversationId)
                ChatEvent.Deleted -> environment.onNewConversation()
                is ChatEvent.Toast -> platform.toast(event.message)
                is ChatEvent.Preview -> previewing = FileZoomPreview(event.file, "conversation:${event.file.id}")
            }
        }
    }

    val actions = MessageActions(
        copy = { text ->
            platform.copy(text)
            haptics.impact(Haptics.Event.Copy)
            platform.toast(platform.string(R.string.message_copied))
        },
        share = platform::shareText,
        edit = if (model.capabilities.edit && !state.phase.isActive) model::beginEdit else null,
        branch = if (model.capabilities.branch && !state.phase.isActive) ({ confirmBranch = it }) else null,
    )

    val attach = AttachOptions(
        camera = if (model.capabilities.attachments) platform::takePhoto else null,
        photos = if (model.capabilities.attachments) platform::pickPhotos else null,
        files = if (model.capabilities.attachments) platform::pickFiles else null,
        services = if (model.capabilities.services || state.conversationId == null) {
            { choosingServices = true }
        } else null,
    )

    LaunchedEffect(platform, model) { platform.onAttachments = model::addAttachments }
    val context = androidx.compose.ui.platform.LocalContext.current
    val exportTitle = stringResource(R.string.conversation_untitled)
    val speechScope = rememberCoroutineScope()
    val exportScope = rememberCoroutineScope()
    val view = androidx.compose.ui.platform.LocalView.current
    val speech = remember(model) {
        ConversationSpeechInput(context, speechScope, haptics, platform::requestMicrophone) { on -> view.keepScreenOn = on }
    }
    DisposableEffect(speech) { onDispose { speech.cancel("pageDisappear") } }
    LaunchedEffect(lifecycle, speech) {
        lifecycle.currentStateFlow.collect { current -> if (current < Lifecycle.State.RESUMED) speech.interrupt("scenePhase") }
    }
    LaunchedEffect(state.conversationId) { speech.cancel("conversationChanged") }
    speech.notice?.let { notice ->
        LaunchedEffect(notice) {
            if (notice.isError) platform.error(platform.string(notice.message)) else platform.toast(platform.string(notice.message))
            speech.notice = null
        }
    }
    fun beginSpeech(trigger: ConversationSpeechInput.Trigger) {
        if (speech.isPresented) return
        val composer = model.composer
        val draftID = composer.draftID
        val draft = composer.draft
        val destination = if (composer.isEmpty) ConversationSpeechInput.Destination.Send else ConversationSpeechInput.Destination.Draft
        composer.setAttachmentMenuPresented(false)
        speech.begin(trigger, destination) { outcome ->
            val unchanged = composer.draftID == draftID && composer.draft == draft
            composer.appendDictation(outcome.text)
            if (outcome !is ConversationSpeechInput.Outcome.Finished || (destination == ConversationSpeechInput.Destination.Send && !unchanged)) {
                speech.notice = ConversationSpeechInput.Notice(R.string.speech_kept_in_draft)
                return@begin
            }
            if (destination == ConversationSpeechInput.Destination.Send) {
                haptics.impact(Haptics.Event.Send)
                model.send(environment.skills)
            }
        }
    }

    val links = remember(model, platform) {
        LinkRouter { url ->
            when (val destination = ConversationLinkDestination(url)) {
                is ConversationLinkDestination.File -> model.open(FileRef(destination.path.substringAfterLast('/'), path = destination.path, attachmentId = null))
                is ConversationLinkDestination.ConversationFile -> model.open(FileRef(destination.name, path = null, attachmentId = destination.name))
                else -> if (!LinkOpener.open(context, url)) platform.toast(platform.string(R.string.no_app))
            }
        }
    }
    val fileResolver = state.conversationId?.let { id -> remember(id, model) { ConversationFileResolver(id) { file -> model.client.download(id, file.path, file.attachmentId) } } }
    val viewportLayout = remember { ConversationViewportLayout() }
    var composerTop by remember { mutableFloatStateOf(0f) }
    var headerHeight by remember { mutableFloatStateOf(0f) }
    val density = LocalDensity.current
    CompositionLocalProvider(LocalConversationLinkHandler provides links, LocalConversationFileResolver provides fileResolver, LocalConversationRepositories provides repositories, LocalServiceRows provides environment.services, LocalServiceLogin provides if (model.client.isLocal) model::loginService else null) {
    Box(Modifier.fillMaxSize().background(LocalOxColors.current.conversationSurface).imePadding()) {
        when (val load = state.load) {
            LoadState.Loading -> ConversationOpeningShell(showsLoader = true)
            is LoadState.Failed -> Column(
                Modifier.fillMaxSize().padding(OxSpacing.xl),
                verticalArrangement = Arrangement.spacedBy(OxSpacing.md, Alignment.CenterVertically),
                horizontalAlignment = Alignment.CenterHorizontally,
            ) {
                Text(load.message, color = MaterialTheme.colorScheme.error, textAlign = TextAlign.Center, modifier = Modifier.testTag("conversation.error"))
                ChipButton(stringResource(R.string.host_retry), "conversation.reload", style = ChipStyle.Primary, onClick = model::reload)
            }
            LoadState.Ready -> Transcript(
                state = state,
                actions = actions,
                viewportLayout = viewportLayout,
                composerTop = composerTop,
                headerHeight = headerHeight,
                onSteps = { steps = it },
                onFile = model::open,
                onResume = model::resume,
                onRetryFailed = if (model.capabilities.retryFailed) model::retryFailed else null,
                onFollow = { model.sendText(it.message) },
                onCancelQueued = if (model.capabilities.cancelQueued) model::cancelQueued else null,
                onParent = environment.onOpenConversation,
                onOlderHistory = model::loadOlderHistory,
            )
        }
        Header(
            state = state,
            canChangeModel = model.capabilities.setModel,
            canRename = model.capabilities.rename,
            canDelete = model.capabilities.delete,
            hasFiles = model.capabilities.attachments && conversationFiles(state.items).isNotEmpty(),
            onSidebar = environment.onOpenSidebar,
            onModel = { choosingModel = true },
            onTemporary = { model.setTemporary(!state.temporary) },
            onFiles = { showingFiles = true },
            onParent = environment.onOpenConversation,
            onCopy = { actions.copy(model.transcriptText()) },
            onExport = {
                exportScope.launch {
                    try {
                        val host = ai.openox.ox.runtime.LocalHost.shared(context)
                        val number = state.conversationId?.let { host?.number(it) }
                        if (host != null && number != null) {
                            val file = ai.openox.ox.runtime.profile.ConversationPackageDocument(host, number, state.title ?: exportTitle).write()
                            platform.shareFile(file)
                        } else platform.shareText(model.transcriptText())
                    } catch (error: kotlinx.coroutines.CancellationException) { throw error }
                    catch (error: Exception) { platform.error(error.message.orEmpty()) }
                }
            },
            onRename = { renaming = true },
            onDelete = { confirmDelete = true },
            usageTitle = if (model.capabilities.usage && state.items.isNotEmpty()) {
                state.contextFill?.let { stringResource(R.string.usage_with_fill, percent(it.fraction)) } ?: stringResource(R.string.usage)
            } else null,
            onShowUsage = { showingUsage = true },
            modifier = Modifier.onSizeChanged { headerHeight = it.height.toFloat() },
        )
        Column(
            modifier = Modifier.align(Alignment.BottomCenter).fillMaxWidth().onGloballyPositioned { coordinates ->
                viewportLayout.measureComposerHeight(coordinates.size.height.toFloat())
                composerTop = coordinates.positionInRoot().y
            },
        ) {
            Column(Modifier.navigationBarsPadding()) {
                state.editing?.let { editing ->
                    EditingChip(onCancel = model::cancelEdit, modifier = Modifier.testTag("conversation.cancelEdit.${editing.id}"))
                }
                if (repositories != null && state.repositories.isNotEmpty()) {
                    val labels = remember(state.repositories) { GitRepositoryLabel.labels(state.repositories) }
                    Row(Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()).padding(horizontal = OxSpacing.lg), horizontalArrangement = Arrangement.spacedBy(OxSpacing.sm)) {
                        state.repositories.forEach { repository ->
                            labels[repository.root]?.let { label -> GitRepositoryChip(repository, label) { repositories.open(repository.root) } }
                        }
                    }
                }
                SkillSuggestions(model.draft.text.toString(), environment.skills) { skill -> model.updateDraft("/${skill.name} ") }
                if (model.capabilities.services || state.conversationId == null) {
                    ServiceSuggestions(model.draft.text.toString(), environment.services, state.services, environment.loadServices) { service, remaining ->
                        model.updateDraft(remaining)
                        model.toggleService(service.domain)
                    }
                }
                val prompt = state.pendingPrompt
                if (prompt != null) {
                    if (prompt.fields.isNotEmpty()) UserInputRequestCard(prompt, onAnswer = { answer -> model.respond(prompt, answer) })
                    else PromptDock(prompt, onAnswer = { answer -> model.respond(prompt, answer) })
                } else {
                    Composer(
                        draft = model.draft,
                        attachments = attachments,
                        services = attached,
                        phase = state.phase,
                        attach = attach,
                        onRemoveAttachment = model::removeAttachment,
                        onOpenService = { viewingService = it.domain },
                        onSend = {
                            haptics.impact(Haptics.Event.Send)
                            focusManager.clearFocus()
                            model.send(environment.skills)
                        },
                        onStop = {
                            haptics.impact(Haptics.Event.Stop)
                            model.stop()
                        },
                        composer = model.composer,
                        speech = speech.takeIf { platform.speechAvailable && state.editing == null },
                        onSpeechBegin = ::beginSpeech,
                        placeholder = stringResource(if (state.editing != null) R.string.composer_editing else R.string.composer_placeholder),
                    )
                }
            }
        }
        state.notice?.let { notice ->
            NoticeToast(notice.message, model::dismissNotice, Modifier.align(Alignment.TopCenter).statusBarsPadding().padding(top = 64.dp))
        }
    }

    }
    steps?.let { item -> StepsSheet(item) { steps = null } }
    state.conversationId?.takeIf { showingUsage }?.let { id ->
        ConversationUsageSheet(model.client, id, state.items.size) { showingUsage = false }
    }
    state.conversationId?.let { id ->
        state.repositories.firstOrNull { it.root == openRepository }?.let { repository ->
            GitRepositorySheet(model.client, id, repository, state.phase.isActive) { openRepository = null }
        }
    }
    if (showingFiles) {
        CompositionLocalProvider(LocalConversationFileResolver provides fileResolver) {
            ConversationFilesSheet(conversationFiles(state.items), onOpenFile = { file ->
                showingFiles = false
                model.open(file)
            }) { showingFiles = false }
        }
    }
    if (choosingModel) {
        AgentPickerSheet(
            state, environment.providers, AgentSelection(environment.agents, model::selectAgent, model::selectRemoteModel), thinking = model.capabilities.setModel,
            onLoadProviders = environment.loadProviders,
            onChoose = { chosen: ChatModel ->
                model.chooseModel(chosen)
                choosingModel = false
            },
            onSetUp = environment.onProvidersChanged?.let {
                {
                    choosingModel = false
                    settingUpProviders = true
                }
            },
        ) { choosingModel = false }
    }
    environment.onProvidersChanged?.takeIf { settingUpProviders }?.let { changed ->
        ProvidersSheet(platform, changed) { settingUpProviders = false }
    }
    attached.firstOrNull { it.domain == viewingService }?.let { service ->
        Dialog(onDismissRequest = { viewingService = null }, properties = DialogProperties(usePlatformDefaultWidth = false, decorFitsSystemWindows = false)) {
            ServiceDetailView(service, ServiceDetailPrimaryAction.Attach, isAttached = true, onPrimaryAction = {
                viewingService = null
                model.toggleService(service.domain)
            }, management = null) { viewingService = null }
        }
    }
    if (choosingServices) {
        ServicesSheet(environment.services, state.services, environment.loadServices, model::toggleService) { choosingServices = false }
    }
    if (confirmDelete) {
        ConfirmDialog(
            title = stringResource(R.string.delete_conversation_title),
            message = stringResource(R.string.delete_conversation_message),
            confirm = stringResource(R.string.delete),
            tag = "conversation.delete",
            onConfirm = model::delete,
            onDismiss = { confirmDelete = false },
        )
    }
    confirmBranch?.let { item ->
        ConfirmDialog(
            title = stringResource(R.string.branch_title),
            message = stringResource(R.string.branch_message),
            confirm = stringResource(R.string.branch_confirm),
            tag = "conversation.branch",
            onConfirm = { model.branch(item) },
            onDismiss = { confirmBranch = null },
            destructive = false,
        )
    }
    if (renaming) {
        TextDialog(stringResource(R.string.rename), state.title.orEmpty(), stringResource(R.string.save), "conversation.rename", model::rename) { renaming = false }
    }
    previewing?.let { preview ->
        CompositionLocalProvider(LocalConversationFileResolver provides fileResolver) {
            FilePreviewPresentation(preview, FileActions(open = platform::openFile, share = platform::shareFile)) { previewing = null }
        }
    }
}

@Composable
private fun Transcript(
    state: ChatState,
    actions: MessageActions,
    viewportLayout: ConversationViewportLayout,
    composerTop: Float,
    headerHeight: Float,
    onSteps: (TranscriptItem.Thinking) -> Unit,
    onFile: (FileRef) -> Unit,
    onResume: () -> Unit,
    onRetryFailed: (() -> Unit)?,
    onFollow: (FollowIntent) -> Unit,
    onCancelQueued: ((QueuedMessage) -> Unit)?,
    onParent: (String) -> Unit,
    onOlderHistory: () -> Unit,
) {
    val items = state.items
    val bottomPadding = with(LocalDensity.current) { viewportLayout.composerHeight.toDp() }
    val topPadding = with(LocalDensity.current) { headerHeight.toDp() }
    val blockSpacingPx = with(LocalDensity.current) { ConversationTranscriptMetrics.blockSpacing.toPx() }
    if (items.isEmpty() && state.queued.isEmpty() && !state.phase.isActive) {
        EmptyState(state.temporary)
        return
    }
    val leadingRows = (if (state.parentId != null) 1 else 0) + (if (state.hasOlderHistory) 1 else 0)
    val list = rememberLazyListState(initialFirstVisibleItemIndex = leadingRows + items.lastIndex.coerceAtLeast(0), initialFirstVisibleItemScrollOffset = Int.MAX_VALUE / 4)
    LaunchedEffect(list) {
        var scrolled = false
        snapshotFlow { list.isScrollInProgress }.distinctUntilChanged().collect { scrolling ->
            if (scrolling) scrolled = true
            else if (scrolled) {
                scrolled = false
                if (list.firstVisibleItemIndex == 0) onOlderHistory()
            }
        }
    }
    val scope = rememberCoroutineScope()
    val turnEnds = remember(items, state.phase) {
        items.indices.filter { index ->
            items[index] is TranscriptItem.AgentContent && when (val next = items.getOrNull(index + 1)) {
                null -> !state.phase.isActive
                is TranscriptItem.UserText, is TranscriptItem.UserSkill -> true
                else -> false
            }
        }.map { items[it].id }.toSet()
    }
    val liveId = items.lastOrNull()?.id?.takeIf { state.phase.isActive }
    val lastUserId = items.lastOrNull { it is TranscriptItem.UserText || it is TranscriptItem.UserSkill }?.id
    var seenUserId by remember { mutableStateOf(lastUserId.takeUnless { items.size <= 1 && state.phase.isActive }) }
    val pin = rememberTranscriptPin(list)
    var handoff by remember { mutableStateOf<ConversationSendHandoff>(ConversationSendHandoff.Idle) }
    val rise = remember { Animatable(0f) }
    val reveal = remember { Animatable(1f) }
    LaunchedEffect(lastUserId) {
        if (lastUserId == null || lastUserId == seenUserId) return@LaunchedEffect
        seenUserId = lastUserId
        handoff = ConversationSendHandoff.WaitingForAnchor(ConversationSendHandoff.Capture(lastUserId, composerTop, readingHistory = list.canScrollForward))
        reveal.snapTo(ConversationSendHandoff.REVEAL_START_OPACITY)
        val index = items.indexOfFirst { it.id == lastUserId }
        if (index >= 0) pin.pin(lastUserId, leadingRows + index)
    }
    LaunchedEffect(handoff.submissionID) {
        if (handoff.submissionID == null) return@LaunchedEffect
        val positioned = snapshotFlow { handoff }.filterIsInstance<ConversationSendHandoff.Positioned>().first()
        val id = positioned.capture.submissionID
        OxLog.info("ConversationUX.sendHandoff", "conversation" to state.conversationId, "phase" to "animating", "submission" to id, "rise" to positioned.offset.toInt())
        rise.snapTo(positioned.offset)
        handoff = ConversationSendHandoff.Animating(id)
        coroutineScope {
            launch { reveal.animateTo(1f, ConversationSendHandoff.reveal) }
            rise.animateTo(0f, ConversationSendHandoff.rise)
        }
        if (handoff.submissionID == id) handoff = ConversationSendHandoff.Idle
        OxLog.info("ConversationUX.sendHandoff", "conversation" to state.conversationId, "phase" to "settled", "submission" to id)
    }
    StickToEndEffect(list, pinned = pin.key != null && state.phase.isActive)
    val awayFromBottom by remember { derivedStateOf { list.canScrollForward } }
    Box(Modifier.fillMaxSize().onSizeChanged { size ->
        viewportLayout.measureViewport(size.height.toFloat(), bottomMargin = viewportLayout.composerHeight, focused = false)
    }) {
        LazyColumn(
            state = list,
            modifier = Modifier.fillMaxSize().testTag("conversation.transcript"),
            contentPadding = PaddingValues(start = OxSpacing.lg, end = OxSpacing.lg, top = topPadding, bottom = bottomPadding + OxSpacing.md),
            verticalArrangement = Arrangement.spacedBy(ConversationTranscriptMetrics.blockSpacing),
        ) {
            state.parentId?.let { parent ->
                item(key = "parent") { ParentLink(state.parentTitle, onClick = { onParent(parent) }) }
            }
            if (state.hasOlderHistory) {
                item(key = "earlierWindowBoundary") {
                    val label = stringResource(R.string.loading_earlier_messages)
                    Box(Modifier.fillMaxWidth().height(44.dp).clickable(enabled = !state.loadingHistory, onClick = onOlderHistory)
                        .semantics { contentDescription = label }.testTag("conversation.loadOlderHistory"), contentAlignment = Alignment.Center) {
                        CircularProgressIndicator(Modifier.size(20.dp), color = LocalOxColors.current.secondary, strokeWidth = 2.dp)
                    }
                }
            }
            items(items, key = { it.id }) { item ->
                val rising = item.id == handoff.submissionID
                Box(
                    Modifier.fillMaxWidth().widthIn(max = OxSpacing.readable).animateItem(fadeInSpec = rowFade, placementSpec = null, fadeOutSpec = null)
                        .then(if (rising) Modifier.graphicsLayer {
                            translationY = rise.value
                            alpha = reveal.value
                        }.onGloballyPositioned { coordinates ->
                            val current = handoff as? ConversationSendHandoff.WaitingForAnchor ?: return@onGloballyPositioned
                            val frame = coordinates.boundsInRoot()
                            val measured = current.measure(frame, item.id) as ConversationSendHandoff.WaitingForAnchor
                            val capture = measured.capture
                            val start = capture.originY - blockSpacingPx
                            handoff = ConversationSendHandoff.Positioned(capture, offset = if (capture.readingHistory) 0f else maxOf(0f, start - frame.top), anchorTop = frame.top)
                        } else Modifier),
                ) {
                    TranscriptRow(item, turnEnd = item.id in turnEnds, live = item.id == liveId, actions = actions, onSteps = onSteps, onFile = onFile)
                }
            }
            if (state.followIntents.isNotEmpty() && !state.phase.isActive) {
                item(key = "follow") { FollowIntents(state.followIntents, onFollow) }
            }
            state.turnEnding?.takeIf { !state.phase.isActive && state.queued.isEmpty() }?.let { ending ->
                item(key = "turn-ending") { TurnEndingCard(ending, onResume, onRetryFailed) }
            }
            items(state.queued, key = { "q-${it.id}" }) { queued -> QueuedBubble(queued, onCancelQueued) }
            if (pin.runway > 0) {
                item(key = RUNWAY) { Spacer(Modifier.fillMaxWidth().height(with(LocalDensity.current) { pin.runway.toDp() })) }
            }
        }
        AnimatedVisibility(
            visible = awayFromBottom,
            enter = fadeIn(spring(stiffness = Spring.StiffnessMedium)) + scaleIn(initialScale = 0.5f),
            exit = fadeOut(spring(stiffness = Spring.StiffnessMedium)) + scaleOut(targetScale = 0.5f),
            modifier = Modifier.align(Alignment.BottomEnd).padding(end = OxSpacing.xl, bottom = bottomPadding + OxSpacing.sm),
        ) {
            GlassCircleButton(Icons.Filled.KeyboardArrowDown, stringResource(R.string.scroll_to_bottom), "conversation.scrollToBottom", Modifier.size(38.dp)) {
                scope.launch { list.scrollToEnd(animated = true) }
            }
        }
    }
}

internal const val RUNWAY = "runway"

private val rowFade = spring<Float>(stiffness = Spring.StiffnessMediumLow)

class Attachment(val id: Long, val name: String, val bytes: ByteArray)

data class ChatModel(val providerId: String, val modelId: String, val name: String, val effort: String? = null)

sealed interface RunPhase {
    data object Idle : RunPhase
    data object Sending : RunPhase
    data class AwaitingStart(val blockCount: Int, val since: Long) : RunPhase
    data object Running : RunPhase
    data object Stopping : RunPhase

    val isActive: Boolean get() = this != Idle
}

sealed interface LoadState {
    data object Loading : LoadState
    data object Ready : LoadState
    data class Failed(val message: String) : LoadState
}

data class Notice(val message: String, val connection: Boolean)

data class ChatState(
    val conversationId: String?,
    val load: LoadState,
    val title: String? = null,
    val model: ChatModel? = null,
    val temporary: Boolean = false,
    val items: List<TranscriptItem> = emptyList(),
    val hasOlderHistory: Boolean = false,
    val loadingHistory: Boolean = false,
    val pendingPrompt: PendingPrompt? = null,
    val turnEnding: TurnEnding? = null,
    val followIntents: List<FollowIntent> = emptyList(),
    val queued: List<QueuedMessage> = emptyList(),
    val services: List<String> = emptyList(),
    val parentId: String? = null,
    val parentTitle: String? = null,
    val phase: RunPhase = RunPhase.Idle,
    val editing: TranscriptItem.UserText? = null,
    val notice: Notice? = null,
    val contextFill: ai.openox.ox.android.remote.ContextFill? = null,
    val agentName: String? = null,
    val agentEndpoint: String? = null,
    val repositories: List<ai.openox.ox.android.remote.GitRepositoryRow> = emptyList(),
    val workingDirectory: String? = null,
) {
    val isDraft: Boolean get() = conversationId == null || (items.isEmpty() && queued.isEmpty() && !phase.isActive)
}

sealed interface ChatEvent {
    data class Open(val conversationId: String) : ChatEvent
    data object Deleted : ChatEvent
    data class Toast(val message: String) : ChatEvent
    data class Preview(val file: FileRef) : ChatEvent
}

class ChatViewModel(internal val client: HostClient, initialId: String?, defaultModel: ChatModel?) : ViewModel() {
    private val _state = MutableStateFlow(
        ChatState(conversationId = initialId, load = if (initialId == null) LoadState.Ready else LoadState.Loading, model = defaultModel),
    )
    val state: StateFlow<ChatState> = _state.asStateFlow()

    val composer = ConversationComposerModel()
    val draft: TextFieldState get() = composer.draftText
    val attachments: StateFlow<List<Attachment>> get() = composer.draftAttachments

    private val _events = Channel<ChatEvent>(Channel.BUFFERED)
    val events = _events.receiveAsFlow()

    private var blocks: List<JsonObject> = emptyList()
    private val useView = client.supports("conversations.view")

    val capabilities = Capabilities(client)

    fun updateDraft(value: String) = composer.replaceDraft(value)

    fun offerDefaultModel(model: ChatModel?) {
        if (model != null) _state.update { if (it.isDraft && it.model == null) it.copy(model = model) else it }
    }

    suspend fun observe() {
        if (_state.value.conversationId != null) {
            if (_state.value.load is LoadState.Ready) refresh() else load()
        }
        _state.map { it.phase.isActive }.distinctUntilChanged().collectLatest { active ->
            while (true) {
                delay(if (active) ACTIVE_POLL else IDLE_POLL)
                if (_state.value.load is LoadState.Ready && _state.value.conversationId != null) refresh()
            }
        }
    }

    fun loginService(domain: String) {
        val id = _state.value.conversationId ?: return
        viewModelScope.launch {
            try {
                client.loginService(id, domain)
                refresh()
            } catch (error: CancellationException) {
                throw error
            } catch (error: Exception) {
                OxLog.error("Conversation.loginService failed", error, "domain" to domain)
                notice(Notice(error.message ?: "The service operation failed", connection = false))
            }
        }
    }

    fun loadOlderHistory() {
        val state = _state.value
        val id = state.conversationId ?: return
        if (!state.hasOlderHistory || state.loadingHistory) return
        _state.update { it.copy(loadingHistory = true) }
        viewModelScope.launch {
            try {
                client.loadOlderHistory(id)
                refresh()
            } finally {
                _state.update { it.copy(loadingHistory = false) }
            }
        }
    }

    fun reload() {
        _state.update { it.copy(load = LoadState.Loading) }
        viewModelScope.launch { load() }
    }

    fun chooseModel(model: ChatModel) {
        val id = _state.value.conversationId
        OxLog.info("chat.model", "provider" to model.providerId, "model" to model.modelId, "effort" to model.effort, "existing" to (id != null))
        if (id == null) {
            _state.update { if (it.isDraft) it.copy(model = model) else it }
        } else if (capabilities.setModel) {
            perform("conversation.model") { client.setModel(id, model.providerId, model.modelId, model.effort) }
        }
    }

    fun selectAgent(endpoint: String?, name: String?) {
        val selected = _state.value.conversationId == null
        OxLog.info("AgentPicker.agent", "agent" to (endpoint?.let(ai.openox.ox.diagnostics.LogPrivacy::url) ?: "local"), "selected" to selected)
        if (selected) _state.update { it.copy(agentEndpoint = endpoint, agentName = name, model = null, temporary = false) }
    }

    fun selectRemoteModel(model: ChatModel?) {
        if (_state.value.conversationId != null || _state.value.agentEndpoint == null) return
        OxLog.info("AgentPicker.remoteModel", "model" to (model?.modelId ?: "default"))
        _state.update { it.copy(model = model) }
    }

    fun setTemporary(temporary: Boolean) {
        _state.update { if (it.conversationId == null && it.agentEndpoint == null) it.copy(temporary = temporary) else it }
    }

    fun addAttachments(files: List<Pair<String, ByteArray>>) = composer.attach(files)

    fun removeAttachment(attachment: Attachment) = composer.removeDraftAttachment(attachment)

    fun toggleService(domain: String) {
        val next = _state.value.services.let { if (domain in it) it - domain else it + domain }
        _state.update { it.copy(services = next) }
        val id = _state.value.conversationId ?: return
        perform("conversation.services") { client.setServices(id, next) }
    }

    fun beginEdit(item: TranscriptItem.UserText) {
        if (!capabilities.edit) return
        _state.update { it.copy(editing = item) }
        composer.replaceDraft(item.text)
    }

    fun cancelEdit() {
        _state.update { it.copy(editing = null) }
        composer.discardDraft()
    }

    fun send(skills: List<SkillRow> = emptyList()) {
        val ready = _state.value
        if (!composer.canSubmit || ready.phase == RunPhase.Sending || ready.phase == RunPhase.Stopping) return
        ready.editing?.let { item ->
            submitEdit(item, composer.draft.trim())
            return
        }
        val invocation = composer.slashInvocation(skills)
        val taken = composer.takeMessage() ?: return
        val text = taken.text
        val files = taken.attachments
        val skill = invocation?.skill?.name
        val message = invocation?.argument ?: text
        setPhase(RunPhase.Sending)
        viewModelScope.launch {
            val before = blocks.size
            try {
                val id = ensureConversation()
                val result = client.send(id, message, files.map { Upload(it.name, it.bytes) }, skill)
                OxLog.info("conversation.send", "id" to id, "outcome" to result.outcome, "length" to message.length, "attachments" to files.size, "skill" to skill)
                when (result.outcome) {
                    SendOutcome.Queued, SendOutcome.Completed, SendOutcome.NeedsAttention ->
                        setPhase(RunPhase.AwaitingStart(blocks.size, SystemClock.elapsedRealtime()))
                    SendOutcome.Failed, SendOutcome.Cancelled -> {
                        restore(text, files)
                        setPhase(RunPhase.Idle, Notice(result.error ?: "The message was not sent", connection = false))
                    }
                }
                refresh()
            } catch (error: CancellationException) {
                throw error
            } catch (error: Exception) {
                val delivered = error is HostError.Unavailable && error.sent && arrived(before)
                OxLog.warning("conversation.send.failed", error, "delivered" to delivered)
                if (delivered) {
                    setPhase(RunPhase.AwaitingStart(before, SystemClock.elapsedRealtime()))
                    refresh()
                } else {
                    restore(text, files)
                    setPhase(RunPhase.Idle, Notice(error.message ?: "The message was not sent", connection = false))
                }
            }
        }
    }

    fun sendText(text: String) {
        composer.replaceDraft(text)
        send()
    }

    fun resume() = sendText(CONTINUE)

    fun stop() {
        val id = _state.value.conversationId ?: return
        if (_state.value.phase != RunPhase.Running && _state.value.phase !is RunPhase.AwaitingStart) return
        setPhase(RunPhase.Stopping)
        viewModelScope.launch {
            try {
                val result = client.stop(id)
                OxLog.info("conversation.stop", "id" to id, "wasRunning" to result.wasRunning)
                refresh()
            } catch (error: CancellationException) {
                throw error
            } catch (error: Exception) {
                setPhase(RunPhase.Running, Notice(error.message ?: "Could not stop the reply", connection = false))
            }
        }
    }

    fun respond(prompt: PendingPrompt, answer: String) {
        val id = _state.value.conversationId ?: return
        perform("conversation.respond") {
            client.respond(id, prompt.id, answer)
            setPhase(RunPhase.Running)
        }
    }

    fun retryFailed() {
        val id = _state.value.conversationId ?: return
        perform("conversation.retryFailed") {
            client.retryFailed(id)
            setPhase(RunPhase.AwaitingStart(blocks.size, SystemClock.elapsedRealtime()))
        }
    }

    fun branch(item: TranscriptItem.AgentContent) {
        val id = _state.value.conversationId ?: return
        perform("conversation.branch") { _events.send(ChatEvent.Open(client.branch(id, item.id))) }
    }

    fun cancelQueued(message: QueuedMessage) {
        val id = _state.value.conversationId ?: return
        perform("conversation.cancelQueued") { client.cancelQueued(id, message.id) }
    }

    fun rename(title: String) {
        val id = _state.value.conversationId ?: return
        _state.update { it.copy(title = title) }
        perform("conversation.rename") { client.rename(id, title) }
    }

    fun delete() {
        val id = _state.value.conversationId ?: return
        perform("conversation.delete") {
            client.delete(id)
            _events.send(ChatEvent.Deleted)
        }
    }

    fun open(file: FileRef) {
        if (_state.value.conversationId == null) return
        OxLog.info("conversation.file.preview", "filename" to file.name)
        viewModelScope.launch { _events.send(ChatEvent.Preview(file)) }
    }

    fun toast(message: String) {
        viewModelScope.launch { _events.send(ChatEvent.Toast(message)) }
    }

    fun dismissNotice() = notice(null)

    fun transcriptText(): String = _state.value.items.mapNotNull { item ->
        when (item) {
            is TranscriptItem.UserText -> "**You:** ${item.text}"
            is TranscriptItem.AgentContent -> item.parts.filterIsInstance<AgentPart.Text>().joinToString("\n\n") { it.markdown.trim() }.ifBlank { null }
            else -> null
        }
    }.joinToString("\n\n")

    private fun submitEdit(item: TranscriptItem.UserText, text: String) {
        val id = _state.value.conversationId ?: return
        composer.discardDraft()
        _state.update { it.copy(editing = null) }
        setPhase(RunPhase.Sending)
        perform("conversation.edit") {
            adopt(client.edit(id, item.id, text))
            setPhase(RunPhase.AwaitingStart(0, SystemClock.elapsedRealtime()))
        }
    }

    private suspend fun ensureConversation(): String {
        _state.value.conversationId?.let { return it }
        val current = _state.value
        val created = client.newConversation(current.model?.providerId, current.model?.modelId, current.temporary, current.model?.effort, current.agentEndpoint)
        OxLog.info("conversation.new", "id" to created.conversationId, "model" to created.model, "temporary" to created.temporary)
        _state.update { it.copy(conversationId = created.conversationId) }
        if (current.services.isNotEmpty()) client.setServices(created.conversationId, current.services)
        return created.conversationId
    }

    private suspend fun arrived(before: Int): Boolean {
        refresh()
        return blocks.size > before || _state.value.queued.isNotEmpty()
    }

    private suspend fun adopt(id: String) {
        blocks = emptyList()
        _state.update { it.copy(conversationId = id, items = emptyList()) }
        refresh()
    }

    private fun restore(text: String, files: List<Attachment>) = composer.restore(text, files)

    private fun perform(event: String, action: suspend () -> Unit) {
        viewModelScope.launch {
            try {
                action()
                OxLog.info(event, "id" to _state.value.conversationId)
                refresh()
            } catch (error: CancellationException) {
                throw error
            } catch (error: Exception) {
                OxLog.warning("$event.failed", error, "id" to _state.value.conversationId)
                setPhase(if (_state.value.phase == RunPhase.Sending) RunPhase.Idle else _state.value.phase, Notice(error.message ?: "Something went wrong", connection = false))
            }
        }
    }

    private suspend fun load() {
        val id = _state.value.conversationId ?: return
        try {
            if (useView) apply(client.viewConversation(id)) else applySnapshot(client.openConversation(id).let { it.id to it }, opened = true)
        } catch (error: CancellationException) {
            throw error
        } catch (error: Exception) {
            OxLog.warning("conversation.open.failed", error, "id" to id)
            _state.update { it.copy(load = LoadState.Failed(error.message ?: "Could not open the conversation")) }
        }
    }

    private suspend fun refresh() {
        val id = _state.value.conversationId ?: return
        try {
            if (useView) apply(client.viewConversation(id)) else applySnapshot(client.getConversation(id).let { it.id to it }, opened = false)
        } catch (error: CancellationException) {
            throw error
        } catch (error: Exception) {
            OxLog.warning("conversation.refresh.failed", error, "id" to id)
            notice(Notice(error.message ?: "Lost the Host connection", connection = true))
        }
    }

    private fun apply(view: ConversationView) {
        if (!view.id.equals(_state.value.conversationId, ignoreCase = true)) {
            OxLog.info("conversation.view.stale", "id" to view.id, "current" to _state.value.conversationId)
            return
        }
        val old = blocks
        val changed = view.blocks != old
        if (changed) blocks = view.blocks
        _state.update { previous ->
            previous.copy(
                conversationId = view.id,
                load = LoadState.Ready,
                title = view.title.ifBlank { null },
                model = modelOf(view.providerId, view.model) ?: previous.model,
                temporary = view.temporary,
                hasOlderHistory = view.hasOlderHistory,
                items = if (changed || previous.items.isEmpty()) Transcript.items(blocks, old, previous.items) else previous.items,
                pendingPrompt = view.pendingPrompt,
                turnEnding = view.turnEnding,
                followIntents = view.followIntents,
                queued = view.queued,
                services = view.services,
                parentId = view.parentId,
                parentTitle = view.parentTitle,
                contextFill = view.contextFill,
                agentName = view.agentName,
                repositories = view.repositories,
                workingDirectory = view.workingDirectory,
                phase = nextPhase(previous.phase, view.isBusy, view.blocks.size, view.pendingPrompt != null),
                notice = previous.notice?.takeUnless { it.connection },
            )
        }
    }

    private fun applySnapshot(pair: Pair<String, ConversationSnapshot>, opened: Boolean) {
        val snapshot = pair.second
        val old = blocks
        val changed = snapshot.blocks != old
        if (changed) blocks = snapshot.blocks
        _state.update { previous ->
            previous.copy(
                load = LoadState.Ready,
                model = modelOf(null, snapshot.model) ?: previous.model,
                items = if (changed || opened) Transcript.items(blocks, old, previous.items) else previous.items,
                pendingPrompt = snapshot.pendingPrompt,
                phase = nextPhase(previous.phase, snapshot.isBusy, snapshot.blocks.size, snapshot.pendingPrompt != null),
                notice = previous.notice?.takeUnless { it.connection },
            )
        }
    }

    private fun modelOf(providerId: String?, model: JsonObject): ChatModel? {
        val id = (model["id"] as? JsonPrimitive)?.contentOrNull ?: return null
        val name = (model["displayName"] as? JsonPrimitive)?.contentOrNull ?: id
        return ChatModel(providerId ?: "", id, name, (model["reasoningEffort"] as? JsonPrimitive)?.contentOrNull)
    }

    private fun nextPhase(current: RunPhase, busy: Boolean, blockCount: Int, prompting: Boolean): RunPhase = when {
        current == RunPhase.Sending -> current
        busy -> if (current == RunPhase.Stopping) current else RunPhase.Running
        current is RunPhase.AwaitingStart ->
            if (blockCount > current.blockCount + 1 || prompting ||
                SystemClock.elapsedRealtime() - current.since > START_GRACE.inWholeMilliseconds
            ) RunPhase.Idle else current
        else -> RunPhase.Idle
    }

    private fun setPhase(phase: RunPhase, notice: Notice? = null) {
        _state.update { it.copy(phase = phase, notice = notice ?: it.notice) }
    }

    private fun notice(notice: Notice?) {
        _state.update { it.copy(notice = notice) }
    }

    class Capabilities(client: HostClient) {
        val edit = client.supports("conversations.edit")
        val branch = client.supports("conversations.branch")
        val delete = client.supports("conversations.delete")
        val rename = client.supports("conversations.rename")
        val attachments = client.supports("files.download")
        val services = client.supports("conversations.setServices")
        val setModel = client.supports("conversations.setModel")
        val retryFailed = client.supports("conversations.retryFailed")
        val cancelQueued = client.supports("conversations.cancelQueued")
        val usage = client.supports("conversations.usage")
        val repositories = client.supports("conversations.repositoryStatus")
    }

    private companion object {
        val ACTIVE_POLL = 350.milliseconds
        val IDLE_POLL = 3.seconds
        val START_GRACE = 8.seconds
        const val CONTINUE = "Continue"
    }
}

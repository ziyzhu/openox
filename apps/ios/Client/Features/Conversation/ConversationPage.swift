import SwiftUI
import AVFAudio
import UIKit
import WebKit
import PhotosUI
import UniformTypeIdentifiers
import StoreKit

private struct DelayedActivityKey: Equatable {
    let conversationID: UUID
    let activity: Conversation.Activity
    let transcriptRevision: UInt64
}

struct ConversationPage: View {
    let conversation: Conversation
    let historyOpenRequestID: UUID
    let isCurrentConversation: () -> Bool
    let allowsReviewRequest: Bool
    let hidesTranscript: Bool
    let composerFocusRequestID: UUID?
    let onComposerFocusRequestHandled: (UUID) -> Void
    let onShowSidebar: () -> Void
    let onToggleTemporary: () -> Void
    let onDeleteConversation: () -> Void
    let onBranch: (UUID) -> Void
    let onOpenConversation: (UUID) -> Void
    let onRenameFile: (FileItem, String) async throws -> FileItem
    let onDeleteFile: (FileItem) async throws -> Void
    let onExploreServices: () -> Void
    let onFileNavigationChange: (Bool) -> Void
    let onInitialTranscriptPresented: () -> Void
    @Environment(ServiceManager.self) private var serviceManager
    private var providerRegistry: ProviderRegistry { .shared }
    private var hasLocalDefaultModel: Bool { providerRegistry.defaultModel != nil }

    private var isModelConfigured: Bool { conversation.remoteAgent != nil || hasLocalDefaultModel }

    private var modelAccessNeedsAttention: Bool {
        conversation.remoteAgent == nil && providerRegistry.client(id: conversation.modelSelection.providerID) == nil
    }

    @State var composer = ConversationComposerModel()
    @State private var speechInput = ConversationSpeechInput()
    @Environment(\.scenePhase) private var scenePhase
    @Environment(\.requestReview) private var requestReview
    @State private var latestSubmissionID: UUID?
    @State private var sendHandoff = ConversationSendHandoff.idle
    @State private var composerInputFrame = CGRect.zero
    @State private var sendTranscriptTail: CGFloat = 0

    private var holdsTranscript: Bool {
        switch sendHandoff {
        case .waitingForAnchor(let capture), .positioned(let capture, _, _): risesFromComposer(capture)
        case .idle, .animating: false
        }
    }

    private func risesFromComposer(_ capture: ConversationSendHandoff.Capture) -> Bool {
        !reduceMotion && capture.start == .composer
    }

    private var hidesOpeningSend: Bool {
        switch sendHandoff {
        case .waitingForAnchor(let capture), .positioned(let capture, _, _): capture.start == .opening
        case .idle, .animating: !hasOpenedTranscript && conversation.hasOpeningSubmission
        }
    }
    @FocusState private var composerFocused: Bool
    @State private var webInputFocused = false
    private enum MessageEditing: Equatable {
        case inactive
        case editing(blockID: UUID, draft: AttributedString)

        var blockID: UUID? {
            if case .editing(let blockID, _) = self { blockID } else { nil }
        }

        var draft: AttributedString {
            if case .editing(_, let draft) = self { draft } else { AttributedString() }
        }
    }
    @State private var messageEditing = MessageEditing.inactive
    private var editedBlockID: UUID? { messageEditing.blockID }
    private var editDraft: Binding<AttributedString> {
        Binding(
            get: { messageEditing.draft },
            set: { draft in
                guard let blockID = messageEditing.blockID else { return }
                messageEditing = .editing(blockID: blockID, draft: draft)
            }
        )
    }
    @State private var pendingFilePreview: FileItem?
    @State private var navigationFile: FileItem?
    @State private var navigationSkill: SkillDraft?
    @State private var photoPickerItems: [PhotosPickerItem] = []
    @State private var fileMutation: FileMutation?
    @State private var fileRevision = 0

    private enum SheetPresentation: Identifiable {
        case modelPicker
        case serviceDetail(Service)
        case conversationFiles
        case conversationUsage
        case repository(String)

        var id: String {
            switch self {
            case .modelPicker: "modelPicker"
            case .serviceDetail(let service): "serviceDetail:\(service.domain)"
            case .conversationFiles: "conversationFiles"
            case .conversationUsage: "conversationUsage"
            case .repository(let root): "repository:\(root)"
            }
        }
    }

    private enum ModalPresentation {
        case sheet(SheetPresentation)
        case camera
        case photos
        case files

        var id: String {
            switch self {
            case .sheet(let sheet): sheet.id
            case .camera: "camera"
            case .photos: "photos"
            case .files: "files"
            }
        }
    }
    @State private var modalPresentation: ModalPresentation?

    private enum AlertPresentation: Equatable {
        case deleteConversation
        case branch(UUID)

        var deletesConversation: Bool { self == .deleteConversation }

        var branchBlockID: UUID? {
            if case .branch(let id) = self { id } else { nil }
        }
    }
    @State private var alertPresentation: AlertPresentation?

    @State private var copiedBlockId: UUID?
    @State private var toast: Toast?
    @State private var choiceInputFocused = false
    @State private var showsDelayedActivity = false
    @State private var isStartingFree = false

    @State private var viewportLayout = ConversationViewportLayout()
    @State private var transcriptWindow = TranscriptWindow()
    @State private var browserPageMount = WebPageMountCoordinator()

    private var browserPage: WebPage? {
        guard let service = serviceManager.inspectionService(domain: BrowserFunctionCatalog.publicNamespace),
              let session = serviceManager.browserActionSessions.existingSession(for: conversation.id, service: service) else {
            return nil
        }
        return session.webPage
    }

    @Environment(\.displayScale) private var displayScale
    @Environment(\.horizontalSizeClass) private var horizontalSizeClass
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.accessibilityReduceTransparency) private var reduceTransparency

    private typealias TurnID = UUID

    @ScaledMetric(relativeTo: .title3) private var iconButtonSize: CGFloat = 44

    @ScaledMetric(relativeTo: .body) private var composerButtonSize: CGFloat = 34

    private func isPresenting(_ presentation: ModalPresentation) -> Binding<Bool> {
        Binding(
            get: { modalPresentation?.id == presentation.id },
            set: { presented in
                if presented {
                    modalPresentation = presentation
                } else if modalPresentation?.id == presentation.id {
                    modalPresentation = nil
                }
            }
        )
    }

    private func presentsAlert(_ matches: @escaping (AlertPresentation) -> Bool) -> Binding<Bool> {
        Binding(
            get: { alertPresentation.map(matches) ?? false },
            set: { presented in
                if !presented, let alertPresentation, matches(alertPresentation) {
                    self.alertPresentation = nil
                }
            }
        )
    }

    private var sheetPresentation: Binding<SheetPresentation?> {
        Binding(
            get: {
                guard case .sheet(let sheet) = modalPresentation else { return nil }
                return sheet
            },
            set: { sheet in
                if let sheet {
                    modalPresentation = .sheet(sheet)
                } else if case .sheet = modalPresentation {
                    modalPresentation = nil
                }
            }
        )
    }

    private func presentRepository(_ root: String) {
        Log.ui.info("ConversationPage.repositoryPresent conversation=\(conversation.id) composerFocused=\(composerFocused)")
        composerFocused = false
        modalPresentation = .sheet(.repository(root))
    }

    private func presentServiceDetail(_ service: Service) {
        Log.ui.info("ConversationPage.serviceDetailPresent conversation=\(conversation.id) domain=\(service.domain) composerFocused=\(composerFocused)")
        composerFocused = false
        modalPresentation = .sheet(.serviceDetail(service))
    }

    var body: some View {
        NavigationStack {
            page
                .navigationDestination(isPresented: fileNavigationPresented) {
                    if let file = navigationFile {
                        Group {
                            if file.usesDedicatedPreview {
                                FileNavigationPage(file: file)
                            } else {
                                FilePreviewPresentation(file: file)
                            }
                        }
                            .onAppear {
                                Log.ui.info("ConversationPage.fileNavigation present conversation=\(conversation.id) filename=\(file.fileName)")
                                onFileNavigationChange(true)
                            }
                            .onDisappear {
                                Log.ui.info("ConversationPage.fileNavigation return conversation=\(conversation.id) filename=\(file.fileName)")
                                onFileNavigationChange(false)
                            }
                    }
                }
                .navigationDestination(item: $navigationSkill) { draft in
                    SkillEditorView(
                        draft: draft,
                        skills: .shared,
                        profileID: StorageRoot.shared.activeId
                    )
                        .onAppear {
                            Log.ui.info("ConversationPage.skillNavigation present conversation=\(conversation.id) name=\(draft.name)")
                            onFileNavigationChange(true)
                        }
                        .onDisappear {
                            Log.ui.info("ConversationPage.skillNavigation return conversation=\(conversation.id) name=\(draft.name)")
                            onFileNavigationChange(false)
                        }
                }
        }
        .background(Theme.Colors.conversationSurface.opacity(horizontalSizeClass == .compact ? 0 : 1))
    }

    private var page: some View {
        let interaction = activeInteraction
        let isLogin = if case .serviceControl(let item) = interaction, case .login = item.control { true } else { false }
        let mountsComposer = interaction == nil || isLogin
        let showsComposer = mountsComposer && !webInputFocused
        let authProbe = conversation.pendingServiceControl.flatMap { item -> Conversation.PendingServiceControl? in
            guard isAttached(item.control), case .login = item.control else { return nil }
            return item
        }
        return ConversationTranscriptProjection(
            conversation: conversation,
            transcriptWindow: transcriptWindow,
            interaction: interaction
        ) { projection in
            projectedPage(
                projection,
                mountsComposer: mountsComposer,
                showsComposer: showsComposer,
                authProbe: authProbe
            )
        }
        .environment(\.openConversation, OpenConversationAction(
            sourceConversationID: conversation.id,
            perform: onOpenConversation
        ))
        .environment(\.conversationRepositories, ConversationRepositories(
            repositories: conversation.remoteAgent?.repositories ?? [],
            workingDirectory: conversation.remoteAgent?.cwd ?? conversation.remoteAgent?.folder,
            open: presentRepository
        ))
        .environment(\.conversationFileResolver, ConversationFileResolver(
            conversationID: conversation.id,
            revision: conversation.filesRevision,
            resolve: { [weak conversation] path in await conversation?.messageFile(path: path) },
            read: { [weak conversation] path in
                guard let conversation else { throw CancellationError() }
                return try await conversation.fileBackend(operation: "read", path: path, arguments: .object([:]))
            }
        ))
    }

    private func projectedPage(
        _ projection: ConversationTranscriptProjectionSnapshot,
        mountsComposer: Bool,
        showsComposer: Bool,
        authProbe: Conversation.PendingServiceControl?
    ) -> some View {
        let floatsTopStrip = floatsTopStrip(showsComposer: showsComposer)
        let dockClearance = ConversationViewportLayout.responseComposerSpacing
            + (floatsTopStrip ? ConversationComposer.floatingTopStripClearance : 0)
        let totalBlockCount = projection.totalBlockCount
        let requestedSourceRange = projection.sourceRange
        let requestedSourceIDs = projection.sourceBlockIDs
        let blocks = projection.blocks.filter { !isEndedHandoff($0) }
        let dockedPrompt: Conversation.PendingPrompt? = if case .prompt(let prompt) = activeInteraction { prompt } else { nil }
        let transcript = transcript(
            blocks: blocks,
            latestCanvasBlockIDs: projection.latestCanvasBlockIDs,
            totalBlockCount: totalBlockCount,
            sourceRange: requestedSourceRange,
            sourceBlockIDs: requestedSourceIDs,
            dockClearance: dockClearance
        )
            .opacity(hidesTranscript || hidesOpeningSend ? 0 : 1)
            .toast($toast, accessibilityIdentifier: A11yID.ConversationControls.toast)
            .task(id: MessageFilesKey(conversation: conversation.id, blocks: conversation.transcriptBlockCount,
                                      isBusy: conversation.isBusy, files: conversation.filesRevision)) {
                guard !conversation.isBusy else { return }
                await conversation.refreshMessageFiles()
            }
            .safeAreaBar(edge: .top, spacing: 0) {
                VStack(spacing: 0) {
                    pageTopBar(blockCount: totalBlockCount)
                    if modelAccessNeedsAttention {
                        ConversationModelAccessNotice { modalPresentation = .sheet(.modelPicker) }
                    }
                }
            }
            .onChange(of: toast?.id) { _, _ in
                if toast == nil {
                    copiedBlockId = nil
                    conversation.clearNotice()
                }
            }
            .onChange(of: conversation.notice, initial: true) { previous, notice in
                if case .outsideTurn(let message) = notice {
                    toast = Toast(message: message, role: .error)
                } else if previous.errorMessage != nil, toast?.role == .error {
                    toast = nil
                }
            }
            .onChange(of: serviceManager.repositoryState, initial: true) { _, state in
                guard case .failed(let failure) = state else { return }
                let message = String(
                    format: L10n.string(
                        "Ox Server: %@",
                        comment: "Error shown on conversation when the configured Ox Server cannot be reached."
                    ),
                    failure
                )
                toast = Toast(message: message, role: .error, duration: 4)
            }
        let composedTranscript = transcript
            .accessibilityHidden(speechInput.isPresented)
            .safeAreaInset(edge: .bottom, spacing: 0) {
                ZStack(alignment: .bottom) {
                    if mountsComposer {
                        composerDock(floatsTopStrip: floatsTopStrip)
                        .frame(height: webInputFocused ? 0 : nil, alignment: .bottom)
                        .opacity(webInputFocused ? 0 : 1)
                        .allowsHitTesting(!webInputFocused)
                        .accessibilityHidden(webInputFocused)
                    } else if let dockedPrompt {
                        promptDock(dockedPrompt)
                    }
                }
                .frame(maxWidth: Theme.ContainerWidth.readable)
                .frame(maxWidth: .infinity)
                .onGeometryChange(for: CGRect.self) { $0.frame(in: .global) } action: { _ in
                    scroller.viewportResized()
                }
                .onChange(of: dockedPrompt?.id) { _, id in
                    scroller.promptWillChange(to: id)
                }
                .task(id: sendHandoff.submissionID) { await expireSendHandoff() }
                .animation(reduceMotion ? nil : Theme.Animation.dock, value: dockedPrompt?.id)
                .animation(reduceMotion ? nil : Theme.Animation.dock, value: mountsComposer)
                .transaction(value: dockedPrompt?.id) { transaction in
                    transaction.addAnimationCompletion(criteria: .logicallyComplete) {
                        scroller.promptDidChange(to: dockedPrompt?.id)
                    }
                }
        }
        .background(Theme.Colors.conversationSurface.opacity(horizontalSizeClass == .compact ? 0 : 1))
        .containerBackground(Theme.Colors.conversationSurface.opacity(horizontalSizeClass == .compact ? 0 : 1), for: .navigation)
        .background(ConversationWebInputFocus(isFocused: $webInputFocused))
        .overlay(alignment: .bottomTrailing) {
            if !showsComposer, dockedPrompt == nil {
                ScrollToBottomButton(isPresented: scroller.showsJumpButton, composerButtonSize: composerButtonSize) {
                    scroller.rideToBottom()
                }
                    .padding(.bottom, Theme.Spacing.md)
            }
        }
        .overlay(alignment: .bottom) {
            if showsComposer {
                servicePickerOverlay(floatsTopStrip: floatsTopStrip)
            }
        }
        .overlay(alignment: .bottom) {
            if showsComposer {
                slashPickerOverlay(floatsTopStrip: floatsTopStrip)
            }
        }
        .overlay(alignment: .bottom) {
            if showsComposer, editedBlockID == nil {
                ComposerWebsitePicker(
                    composer: composer,
                    isFocused: composerFocused,
                    composerHeight: effectiveComposerHeight(floatsTopStrip: floatsTopStrip),
                    onSelect: selectWebsiteSuggestion
                )
            }
        }
        let observedTranscript = composedTranscript
        .onChange(of: speechInput.notice) { _, message in
            guard let message else { return }
            toast = message
            speechInput.notice = nil
        }
        .onChange(of: scenePhase) { _, phase in
            if phase != .active { speechInput.interrupt(reason: "scenePhase") }
        }
        .onChange(of: reviewRequestMilestone, initial: true) { _, milestone in
            guard let milestone, reviewRequestMilestone == milestone,
                  ConversationReview.recordAttempt(milestone) else { return }
            requestReview()
        }
        .onChange(of: mountsComposer) { _, mounted in
            if !mounted { composerFocused = false }
        }
        .onChange(of: webInputFocused) { _, focused in
            Log.ui.info("ConversationUX.webInput conversation=\(conversation.id) focused=\(focused)")
        }
        .onChange(of: ObjectIdentifier(conversation)) { _, _ in
            resetSendHandoff()
            speechInput.cancel(reason: "conversationChanged")
            cancelEditing(reason: "conversationChanged", keepFocus: false)
        }
        .onChange(of: editedBlockID) { _, blockID in
            if blockID == nil {
                ClientAutomation.setEditDraft = nil
            } else {
                ClientAutomation.setEditDraft = { editDraft.wrappedValue = AttributedString($0) }
            }
        }
        .onReceive(NotificationCenter.default.publisher(for: AVAudioSession.interruptionNotification)) { notification in
            guard let raw = notification.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt,
                  AVAudioSession.InterruptionType(rawValue: raw) == .began else { return }
            speechInput.interrupt(reason: "audioInterruption")
        }
        .onReceive(NotificationCenter.default.publisher(for: AVAudioSession.mediaServicesWereResetNotification)) { _ in
            speechInput.interrupt(reason: "mediaServicesReset")
        }
        .onReceive(NotificationCenter.default.publisher(for: AVAudioSession.routeChangeNotification)) { notification in
            guard let raw = notification.userInfo?[AVAudioSessionRouteChangeReasonKey] as? UInt,
                  let reason = AVAudioSession.RouteChangeReason(rawValue: raw),
                  reason == .oldDeviceUnavailable || reason == .newDeviceAvailable else { return }
            speechInput.interrupt(reason: reason == .newDeviceAvailable ? "routeNewDevice" : "routeOldDeviceUnavailable")
        }
        .onAppear {
            ClientAutomation.composer = composer
        }
        .onDisappear {
            speechInput.cancel(reason: "pageDisappear")
            if !isCurrentConversation() {
                composer.discardDraft()
            }
            ClientAutomation.setEditDraft = nil
        }
        let serviceObservedTranscript = observedTranscript
        .task(id: conversation.serviceBootstrapRevision) {
            let updated = await conversation.syncToMonoRepository()
            guard !Task.isCancelled else { return }
            if !updated.isEmpty {
                let msg = updated.count == 1
                    ? "\(updated[0]) updated"
                    : "\(updated.count) services updated"
                toast = Toast(message: msg)
            }
        }
        .task(id: conversation.id) {
            await conversation.pruneRemoteRepositories()
        }
        .task(id: authProbe?.id) {
            await resolveLoginControl(authProbe)
        }
        .task(id: DelayedActivityKey(
            conversationID: conversation.id,
            activity: conversation.activity,
            transcriptRevision: conversation.transcriptRevision
        )) {
            await updateDelayedActivity()
        }
        return serviceObservedTranscript
        .toolbar(.hidden, for: .navigationBar)
        .sheet(item: sheetPresentation, onDismiss: sheetDidDismiss) { presented in
            Group {
                switch presented {
                case .modelPicker:
                    AgentPickerSheet(conversation: conversation)
                        .presentationDetents([.medium, .large])
                case .serviceDetail(let service):
                    NavigationStack {
                        ServiceDetailView(
                            initialService: service,
                            primaryAction: .attach,
                            isAttached: conversation.attachedServices.contains { $0.domain == service.domain },
                            onPrimaryAction: {
                                toggleServiceAttachment(service)
                                modalPresentation = nil
                            },
                            browserSessionID: conversation.id
                        )
                    }
                    .presentationDetents([.medium, .large])
                case .conversationFiles:
                    ConversationFilesSheet(files: conversationFiles) { file in
                        pendingFilePreview = file
                        modalPresentation = nil
                        Log.ui.info("ConversationPage.filePreview select conversation=\(conversation.id) filename=\(file.fileName)")
                    }
                    .presentationDetents([.medium, .large])
                case .conversationUsage:
                    ConversationUsageSheet(conversation: conversation)
                        .presentationDetents([.medium, .large])
                case .repository(let root):
                    GitRepositorySheet(conversation: conversation, root: root)
                        .presentationDetents([.medium, .large])
                }
            }
            .presentationDragIndicator(.visible)
            .presentationBackground(Theme.Colors.background)
        }
        .fullScreenCover(isPresented: isPresenting(.camera), onDismiss: sheetDidDismiss) {
            CameraPicker { image in
                if let image { ingestCameraImage(image) }
            }
            .ignoresSafeArea()
        }
        .alert("Delete this conversation?", isPresented: presentsAlert(\.deletesConversation)) {
            Button("Cancel", role: .cancel) {}
            Button("Delete", role: .destructive) {
                Log.ui.info("ConversationPage.deleteConversation conversation=\(conversation.id) blocks=\(conversation.transcript.count)")
                conversation.cancelAll()
                onDeleteConversation()
            }
        } message: {
            Text("This removes the conversation from your history. This can't be undone.")
        }
        .alert(
            "Branch into a new conversation?",
            isPresented: presentsAlert { $0.branchBlockID != nil },
            presenting: alertPresentation?.branchBlockID
        ) { id in
            Button("Cancel", role: .cancel) {}
            Button("Branch") {
                Log.ui.info("ConversationPage.branch conversation=\(conversation.id) atBlock=\(id)")
                onBranch(id)
            }
        } message: { _ in
            Text("Forks this conversation at this reply and switches to the new one. The original stays put.")
        }
        .fileMutationAlerts(
            $fileMutation,
            onRename: renameFile,
            onDelete: deleteFile
        )
        .photosPicker(
            isPresented: isPresenting(.photos),
            selection: $photoPickerItems,
            maxSelectionCount: 10,
            matching: .any(of: [.images, .videos])
        )
        .onChange(of: photoPickerItems) { _, items in
            guard !items.isEmpty else { return }
            let snapshot = items
            photoPickerItems = []
            ingestPhotoItems(snapshot)
        }
        .fileImporter(
            isPresented: isPresenting(.files),
            allowedContentTypes: [.pdf, .image, .movie, .plainText, .sourceCode, .json, .commaSeparatedText],
            allowsMultipleSelection: true
        ) { result in
            switch result {
            case .success(let urls): ingestFileURLs(urls)
            case .failure(let err):
                Log.ui.error("ConversationPage.fileImporter", error: err)
                showAttachmentError(err)
            }
        }
    }

    private func pageTopBar(blockCount: Int) -> some View {
        ConversationPageTopBar(
            conversation: conversation,
            blockCount: blockCount,
            hasFiles: !conversationFiles.isEmpty,
            parent: conversation.parentID.map { parentID in
                ConversationAgentButton.Parent(title: parentTitle) { onOpenConversation(parentID) }
            },
            iconButtonSize: iconButtonSize,
            onShowSidebar: onShowSidebar,
            onToggleTemporary: onToggleTemporary,
            onPickModel: { modalPresentation = .sheet(.modelPicker) },
            onShowFiles: { modalPresentation = .sheet(.conversationFiles) },
            onShowUsage: { modalPresentation = .sheet(.conversationUsage) },
            onCopyTranscript: { copyTranscript(blockCount: blockCount) },
            onDeleteConversation: { alertPresentation = .deleteConversation }
        )
    }

    private func presentPendingFilePreview() {
        guard let file = pendingFilePreview else { return }
        pendingFilePreview = nil
        navigationFile = file
    }

    private func sheetDidDismiss() {
        presentPendingFilePreview()
    }

    private var fileNavigationPresented: Binding<Bool> {
        Binding(
            get: { navigationFile != nil },
            set: { presented in
                if !presented { navigationFile = nil }
            }
        )
    }

    private func startServiceMention() {
        composer.startMention()
        DispatchQueue.main.async { composerFocused = true }
        Log.ui.info("ConversationPage.startServiceMention conversation=\(conversation.id)")
    }

    @ViewBuilder
    private func servicePickerOverlay(floatsTopStrip: Bool) -> some View {
        if editedBlockID == nil {
            ComposerServicePicker(
                composer: composer,
                excludedDomains: Set(conversation.attachedServices.map(\.domain)),
                composerHeight: effectiveComposerHeight(floatsTopStrip: floatsTopStrip),
                onSelect: selectMentionService,
                onExplore: openServiceExplorer
            )
        }
    }

    @ViewBuilder
    private func slashPickerOverlay(floatsTopStrip: Bool) -> some View {
        if editedBlockID == nil {
            ComposerSlashPicker(
                composer: composer,
                isFocused: composerFocused,
                composerHeight: effectiveComposerHeight(floatsTopStrip: floatsTopStrip),
                onSelect: { submitSkill($0, argument: "") }
            )
        }
    }

    private func openWebsite(_ url: URL) {
        Log.ui.info("ConversationPage.openWebsite conversation=\(conversation.id) host=\(url.host ?? "?") disposition=browse")
        prepareComposerSubmission()
        composer.discardDraft()
        holdForSend(conversation.enqueuePage(url))
    }

    private func selectWebsiteSuggestion(_ site: String) {
        guard let url = WebBrowserView.url(from: site) else { return }
        Log.ui.info("ConversationPage.websiteSuggestion conversation=\(conversation.id) site=\(site)")
        openWebsite(url)
    }

    private func effectiveComposerHeight(floatsTopStrip: Bool) -> CGFloat {
        viewportLayout.composerHeight
            + (floatsTopStrip ? ConversationComposer.floatingTopStripClearance : 0)
    }

    private func selectMentionService(_ service: Service) {
        composer.finishMention()
        attachService(service)
        DispatchQueue.main.async { composerFocused = true }
    }

    private func openServiceExplorer() {
        composer.finishMention()
        composerFocused = false
        onExploreServices()
        Log.ui.info("ConversationPage.openServiceExplorer conversation=\(conversation.id)")
    }

    private func handleAttachChoice(_ choice: AttachmentChoice) {
        switch choice {
        case .camera:
            guard UIImagePickerController.isSourceTypeAvailable(.camera) else {
                Log.ui.warning("ConversationPage.attachCamera: no camera on this device")
                showAttachmentError(L10n.string("This device has no camera."))
                return
            }
            modalPresentation = .camera
        case .photos:
            modalPresentation = .photos
        case .files:
            modalPresentation = .files
        case .service(let picked):
            attachService(picked)
        }
    }

    private func attachService(_ picked: Service) {
        Log.ui.info("ConversationPage.attachService conversation=\(conversation.id) picked=\(picked.domain)")
        if conversation.attachService(picked) {
            Haptics.impact(.serviceAttached)
        }
    }

    private func removeService(_ service: Service) {
        Log.ui.info("ConversationPage.removeService conversation=\(conversation.id) service=\(service.domain)")
        conversation.setAttachedServices(conversation.attachedServices.filter { $0.domain != service.domain })
    }

    private func toggleServiceAttachment(_ service: Service) {
        if conversation.attachedServices.contains(where: { $0.domain == service.domain }) {
            removeService(service)
        } else {
            attachService(service)
        }
    }

    private var anyInputFocused: Bool {
        composerFocused || choiceInputFocused
    }

    private var showsActivity: Bool {
        guard sendHandoff == .idle else { return false }
        return switch conversation.activity {
        case .running(.thinking):
            conversation.thinkingActivity == nil
        case .running(.streaming):
            showsDelayedActivity
        case .running(.awaiting), .idle:
            false
        }
    }

    private func updateDelayedActivity() async {
        showsDelayedActivity = false
        guard conversation.activity == .running(.streaming) else { return }
        do {
            try await Task.sleep(for: .milliseconds(700))
        } catch {
            return
        }
        guard !Task.isCancelled, conversation.activity == .running(.streaming) else { return }
        withAnimation(Theme.Animation.standard) {
            showsDelayedActivity = true
        }
    }

    private var childConversations: [ChildConversationSnapshot] {
        conversation.conversationManager?.children(of: conversation) ?? []
    }

    private var parentTitle: String? {
        conversation.parentID.flatMap { conversation.conversationManager?.summary($0)?.displayTitle }
    }

    private func deleteChild(_ id: UUID) {
        _ = conversation.conversationManager?.delete(id)
    }

    private var conversationFiles: [FileItem] {
        var seen = Set<String>()
        return (conversation.folderFiles + conversation.messageFiles + conversation.referencedFiles).filter { seen.insert($0.fileName.lowercased()).inserted }
    }

    private struct MessageFilesKey: Equatable {
        let conversation: Conversation.ID
        let blocks: Int
        let isBusy: Bool
        let files: Int
    }

    private var submissionAnchor: Conversation.SubmissionAnchor? {
        latestSubmissionID.flatMap { conversation.anchor(forSubmissionID: $0) }
    }

    private var anchoredTurnID: TurnID? {
        submissionAnchor?.id
    }


    private var anchoredQueuedMessage: Conversation.QueuedMessage? {
        guard case .queued(let id) = submissionAnchor else { return nil }
        return conversation.queuedMessages.first { $0.id == id }
    }

    private var anchorSlack: CGFloat {
        anchoredTurnID == nil ? 0 : viewportLayout.anchorSlack
    }

    private func floatsTopStrip(showsComposer: Bool) -> Bool {
        showsComposer
            && (editedBlockID != nil || !conversationFiles.isEmpty || !conversation.attachedServices.isEmpty)
    }

    private func messageControls(sourceBlockID: UUID, editableBlock: Block? = nil) -> MessageControls {
        MessageControls(
            onCopy: { text in copyMessage(text, blockId: sourceBlockID) },
            isCopied: copiedBlockId == sourceBlockID,
            canMutate: !conversation.isBusy && !conversation.isTemporary && conversation.remoteAgent == nil,
            onBranch: { alertPresentation = .branch(sourceBlockID) },
            onEdit: {
                if let editableBlock { beginEditing(editableBlock) }
            }
        )
    }

    private var fileControls: FileControls {
        FileControls(
            revision: fileRevision,
            canMutate: !conversation.isTemporary,
            onRename: { beginRenamingFile($0) },
            onDelete: { fileMutation = .deleting($0) }
        )
    }

    @ViewBuilder
    private func conversationBlockHost(_ block: ConversationBlock, latestCanvasBlockIDs: [URL: UUID]) -> some View {
        switch block.kind {
        case .responseFooter(let text, let phase):
            VStack(alignment: .leading, spacing: 0) {
                if phase == .settled {
                    ResponseFooterBlockView(
                        id: block.id,
                        text: text,
                        controls: messageControls(sourceBlockID: block.sourceBlockID)
                    )
                }
                if phase == .streaming, showsActivity {
                    ActivityBubble()
                        .padding(
                            .top,
                            ConversationTranscriptMetrics.blockSpacing - ConversationTranscriptMetrics.responseFooterSpacing
                        )
                        .padding(.horizontal, 4)
                        .transition(.opacity)
                }
            }
        case .serviceControl(let control, let interactionID):
            ConversationServiceControlBlock(
                control: control,
                interactionID: interactionID,
                conversation: conversation,
                prepareServiceControl: prepareServiceControl
            )
                .padding(.horizontal, 4)
        case .userText, .userSkill, .agentContent, .agentFiles, .thinking, .contextCompaction:
            transcriptContentBlock(block, latestCanvasBlockIDs: latestCanvasBlockIDs)
        }
    }

    private func prepareServiceControl(_ control: ServiceControl) -> Bool {
        if isAttached(control) { return true }
        guard let service = serviceManager.service(domain: control.domain) else {
            Log.ui.warning("ConversationPage.serviceControl unavailable conversation=\(conversation.id) domain=\(control.domain)")
            return false
        }
        conversation.attachService(service)
        return true
    }

    private func composerBlock(floatsTopStrip: Bool) -> some View {
        inputBar(floatsTopStrip: floatsTopStrip)
            .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { height in
                guard viewportLayout.measureComposerHeight(height) else { return }
                scroller.viewportResized()
            }
    }

    private func transcriptContentBlock(_ block: ConversationBlock, latestCanvasBlockIDs: [URL: UUID]) -> some View {
        let isTail = block.sourceBlockID == conversation.transcript.last?.id
        let isLatestCanvas: Bool = if case .agentContent(.artifact(let file)) = block.kind,
                                      file.kind == .html {
            latestCanvasBlockIDs[file.fileURL] == block.id
        } else {
            false
        }
        return BlockView(
            block: block,
            isLatestCanvas: isLatestCanvas,
            isStreamingTail: conversation.isStreamingText && isTail,
            conversationID: conversation.id,
            browserPageMount: browserPageMount,
            isThinkingTail: block.isLiveThinking,
            remoteLinkLabel: block.isLiveThinking ? conversation.remoteLinkLabel : nil,
            activityLabel: block.isLiveThinking && conversation.isReviewingBackgroundResult ? String(localized: "Reviewing background result…") : nil,
            allowsLoader: sendHandoff == .idle,
            controls: messageControls(
                sourceBlockID: block.sourceBlockID,
                editableBlock: editableBlock(block)
            ),
            fileControls: fileControls,
            onOpenAttachment: { openAttachment($0) },
            onOpenSkill: { openSkill($0) },
            onOpenLink: { openLink($0) }
        )
    }

    private func editableBlock(_ block: ConversationBlock) -> Block? {
        let kind: Block.Kind
        switch block.kind {
        case .userText(let text, let attachments):
            kind = .userText(text, attachments: attachments)
        case .userSkill(let invocation, let attachments):
            kind = .userSkill(invocation, attachments: attachments)
        case .agentContent, .agentFiles, .thinking, .contextCompaction, .serviceControl, .responseFooter:
            return nil
        }
        return Block(id: block.sourceBlockID, createdAt: block.createdAt, kind: kind)
    }

    private func isEndedHandoff(_ block: ConversationBlock) -> Bool {
        guard case .agentContent(.serviceInspector(let link)) = block.kind else { return false }
        if link.domain == BrowserFunctionCatalog.publicNamespace { return true }
        guard link.isHandoff == true else { return false }
        guard let pageID = link.pageID, let service = serviceManager.inspectionService(domain: link.domain) else { return true }
        return !service.isHandoffActive(pageID: pageID)
    }

    @ViewBuilder
    private func blockRow(
        _ block: ConversationBlock,
        latestCanvasBlockIDs: [URL: UUID],
        identified: Bool = true,
        recordsTail: Bool = false
    ) -> some View {
        let measuresTail = recordsTail && sendHandoff == .idle
        let earlierAnchorID = scroller.earlierRevealAnchorID
        let windowStart = transcriptWindow.firstOrdinal(in: conversation.blockOrdinals)
        let row = conversationBlockHost(block, latestCanvasBlockIDs: latestCanvasBlockIDs)
            .padding(.top, block.spacingBefore)
            .onGeometryChange(for: CGFloat?.self) {
                measuresTail ? $0.frame(in: .global).maxY : nil
            } action: {
                guard let bottom = $0 else { return }
                viewportLayout.transcriptTail = bottom
            }
            .onGeometryChange(for: ConversationViewportController.BlockFrame?.self) { geometry in
                let viewport = geometry.bounds(of: .scrollView(axis: .vertical))
                guard block.id == earlierAnchorID || viewport?.intersects(CGRect(origin: .zero, size: geometry.size)) == true else { return nil }
                return ConversationViewportController.BlockFrame(
                    rect: geometry.frame(in: .scrollView(axis: .vertical)),
                    windowStart: windowStart
                )
            } action: {
                scroller.measureBlock(block.id, frame: $0)
            }

        if identified {
            row.id(block.id)
        } else {
            row
        }
    }

    @ViewBuilder
    private func activityRow(blocks: [ConversationBlock]) -> some View {
        if showsActivity, !blocks.contains(where: {
            if case .responseFooter(_, .streaming) = $0.kind { return true }
            return false
        }) {
            ActivityBubble()
                .id("__activity")
                .transition(.opacity)
                .padding(.top, ConversationTranscriptMetrics.blockSpacing)
                .padding(.horizontal, 4)
        }
    }

    @ViewBuilder
    private var turnEndingRow: some View {
        switch conversation.turnEnding {
        case .stopped:
            TurnEndingCard.stopped(onResume: stoppedTurnResume)
                .id("__stopped")
                .padding(.top, ConversationTranscriptMetrics.blockSpacing)
        case .failed(let message):
            TurnEndingCard.failed(message: message, onRetry: failedTurnRetry, onLogin: failedTurnLogin)
                .id("__failed")
                .padding(.top, ConversationTranscriptMetrics.blockSpacing)
        case nil:
            EmptyView()
        }
    }

    @ViewBuilder
    private var followIntentRows: some View {
        if !conversation.isBusy, conversation.turnEnding == nil, !conversation.followIntents.isEmpty {
            FollowIntentList(intents: conversation.followIntents, onSelect: sendFollowIntent)
                .id("__followIntents")
                .transition(.opacity)
        }
    }

    private func sendFollowIntent(_ intent: FollowIntent) {
        guard ensureModelAccess() else { return }
        prepareComposerSubmission()
        let receipt = conversation.enqueue(intent.message)
        holdForSend(receipt)
        Log.ui.info("ConversationPage.followIntent send conversation=\(conversation.id) submission=\(receipt.id) chars=\(intent.message.count)")
    }

    private var stoppedTurnResume: (() -> Void)? {
        guard isModelConfigured else { return nil }
        return {
            Log.ui.info("ConversationPage.resumeStopped conversation=\(conversation.id)")
            holdForSend(conversation.enqueue(L10n.string("Continue", comment: "Message sent when the user resumes a stopped conversation reply.")))
        }
    }

    private var failedTurnLogin: (() -> Void)? {
        guard case .failed = conversation.turnEnding, let account = conversation.localSubscriptionAccount, !account.isSignedIn else { return nil }
        return {
            Log.ui.info("ConversationPage.loginFailed conversation=\(conversation.id) provider=\(conversation.modelSelection.providerID)")
            modalPresentation = .sheet(.modelPicker)
        }
    }

    private var failedTurnRetry: (() -> Void)? {
        guard case .failed = conversation.turnEnding else { return nil }
        return {
            guard !conversation.isBusy, case .failed = conversation.turnEnding else { return }
            Log.ui.info("ConversationPage.retryFailed conversation=\(conversation.id)")
            guard let receipt = conversation.retryFailedTurn() else { return }
            if conversation.anchor(forSubmissionID: receipt.id) != nil { holdForSend(receipt) }
        }
    }

    @ViewBuilder
    private func queuedRow(_ queued: Conversation.QueuedMessage, identified: Bool = true) -> some View {
        let row = QueuedBubble(
            message: queued,
            showsControls: sendHandoff.submissionID != queued.id,
            onOpenAttachment: { openAttachment($0) },
            onOpenSkill: { openSkill($0) },
            onEdit: { editQueued() }
        ) { conversation.cancelQueued(queued.id) }
            .transition(.opacity)
            .padding(.top, ConversationTranscriptMetrics.blockSpacing)
        if identified {
            row.id(queued.id)
        } else {
            row
        }
    }

    private var queuedRows: some View {
        ForEach(conversation.queuedMessages) { queued in
            queuedRow(queued)
        }
    }

    @State private var scroller = ConversationViewportController()
    @State private var hasOpenedTranscript = false

    private func transcript(
        blocks: [ConversationBlock],
        latestCanvasBlockIDs: [URL: UUID],
        totalBlockCount: Int,
        sourceRange: Range<Int>,
        sourceBlockIDs: [UUID],
        dockClearance: CGFloat
    ) -> some View {
        GeometryReader { outer in
            ScrollView {
                transcriptRows(
                    renderedBlocks: blocks,
                    latestCanvasBlockIDs: latestCanvasBlockIDs,
                    scrollToTurn: { id in
                        await anchorBecameReady(
                            id,
                            anchorTop: outer.frame(in: .global).minY,
                            sourceBlockIDs: sourceBlockIDs,
                            sourceStart: sourceRange.lowerBound,
                            total: totalBlockCount
                        )
                    }
                )
                .environment(\.conversationViewport, scroller)
            }
            .overlayPreferenceValue(LivePageCardAnchorKey.self) { anchors in
                ConversationInlineServicePages(
                    anchors: anchors,
                    browserPage: browserPage,
                    browserPageMount: browserPageMount,
                    servicePageLinks: Dictionary(uniqueKeysWithValues: blocks.compactMap { block in
                        guard case .agentContent(.serviceInspector(let link)) = block.kind else { return nil }
                        return (block.id, link)
                    }),
                    servicePageOwnerIDs: blocks.map(\.id)
                )
            }
            .contentMargins(.bottom, dockClearance, for: .scrollContent)
            .onScrollGeometryChange(for: ConversationViewportController.Frame?.self) { geo in
                let frame = ConversationViewportController.Frame(geo)
                return frame.insetTop == 0 && frame.insetBottom == 0 ? nil : frame
            } action: { _, new in
                guard let new else { return }
                scroller.geometryChanged(new)
            }
            .onScrollPhaseChange { old, new in
                scroller.phaseChanged(from: old, to: new)
                guard new == .idle else { return }
                if transcriptWindow.hasEarlier(in: conversation.blockOrdinals) {
                    revealEarlier(after: old)
                } else if old.isUserDriven, case .partial = conversation.history {
                    Task {
                        await conversation.loadOlderHistory()
                        logTranscriptWindow(reason: "older", total: conversation.transcriptBlockCount)
                        revealEarlier(after: old)
                    }
                }
            }
            .onScrollTargetVisibilityChange(idType: UUID.self, threshold: 0.01) {
                scroller.visibleTargetsChanged($0)
            }
            .defaultScrollAnchor(.bottom, for: .initialOffset)
            .defaultScrollAnchor(scroller.sizeChangeAnchor, for: .sizeChanges)
            .scrollPosition($scroller.position, anchor: .top)
            .modifier(SidebarScrollLockModifier())
            .scrollEdgeEffectStyle(.soft, for: .top)
            .scrollEdgeEffectStyle(.soft, for: .bottom)
            .scrollBounceBehavior(.always, axes: .vertical)
            .scrollDismissesKeyboard(.interactively)
            .dismissesSelectableTextSelection {
                Log.ui.info("ConversationPage.dismissTextSelection conversation=\(conversation.id) via=transcriptTap")
            }
            .simultaneousGesture(TapGesture().onEnded {
                scroller.endBottomPin(reason: "tap")
                guard anyInputFocused else { return }
                Log.ui.info("ConversationUX.intent conversation=\(conversation.id) kind=dismissKeyboard via=transcriptTap")
                composerFocused = false
                if choiceInputFocused {
                    UIApplication.shared.sendAction(#selector(UIResponder.resignFirstResponder), to: nil, from: nil, for: nil)
                }
            })
            .onChange(of: totalBlockCount) { _, total in
                transcriptWindow.reconcile(conversation.blockOrdinals)
                logTranscriptWindow(reason: "blocks", total: total)
            }
            .onChange(of: blocks.map(\.id)) { _, ids in
                scroller.blocksChanged(ids)
            }
            .onChange(of: conversation.isBusy) { _, busy in
                if busy { scroller.endBottomPin(reason: "busy") } else { scroller.endTurnHold(reason: "settled") }
                logTranscriptWindow(reason: busy ? "busy" : "settled", total: totalBlockCount)
            }
            .onChange(of: latestSubmissionID) { _, new in
                guard new != nil else { return }
                transcriptWindow.reconcile(conversation.blockOrdinals)
            }
            .onChange(of: submissionAnchor) { old, new in
                if new == nil { scroller.endTurnHold(reason: "anchorRemoved") }
                guard old != new, let new else { return }
                transcriptWindow.anchor(
                    on: new.id,
                    in: sourceBlockIDs,
                    startingAt: conversation.blockOrdinals.lowerBound + sourceRange.lowerBound,
                    blocks: conversation.blockOrdinals
                )
                logTranscriptWindow(reason: "submissionAnchor", total: totalBlockCount)
            }
            .onChange(of: composerFocused) { _, focused in
                if focused { webInputFocused = false }
            }
            .onChange(of: anyInputFocused) { _, focused in
                scroller.focusChanged(focused, slack: anchorSlack)
            }
            .onChange(of: outer.size.height, initial: true) { _, height in
                viewportLayout.measureViewport(
                    height,
                    bottomMargin: dockClearance,
                    focused: anyInputFocused
                )
            }
            .onChange(of: dockClearance) { _, clearance in
                viewportLayout.measureViewport(
                    outer.size.height,
                    bottomMargin: clearance,
                    focused: anyInputFocused
                )
            }
            .onAppear {
                guard !hasOpenedTranscript else { return }
                openTranscriptAtBottom(total: totalBlockCount)
                if let receipt = conversation.takeOpeningSubmission() {
                    holdForSend(receipt, start: .opening)
                    onInitialTranscriptPresented()
                    Log.ui.info("ConversationUX.lifecycle conversation=\(conversation.id) phase=openingSubmission submission=\(receipt.id)")
                }
            }
            .onChange(of: historyOpenRequestID) { _, _ in
                navigationFile = nil
                navigationSkill = nil
                openTranscriptAtBottom(total: totalBlockCount)
            }
            .onDisappear { scroller.close() }
        }
    }

    private func openTranscriptAtBottom(total: Int) {
        releaseAnchorFloor(reason: "open")
        hasOpenedTranscript = true
        anchorSubmission(nil)
        transcriptWindow.open(conversation.blockOrdinals)
        let range = transcriptWindow.range(in: conversation.blockOrdinals)
        Log.ui.info("ConversationUX.lifecycle conversation=\(conversation.id) phase=viewportOpening target=bottom range=\(range.lowerBound)..<\(range.upperBound) total=\(total) anchor=\(submissionAnchor?.id.uuidString ?? "none") scale=\(displayScale) dynamicType=\(String(describing: dynamicTypeSize)) reduceMotion=\(reduceMotion) reduceTransparency=\(reduceTransparency)")
        scroller.openAtBottom(conversationID: "\(conversation.id)") {
            onInitialTranscriptPresented()
            if conversation.isBusy { scroller.endBottomPin(reason: "busy") }
        }
    }

    private func transcriptRows(
        renderedBlocks: [ConversationBlock],
        latestCanvasBlockIDs: [URL: UUID],
        scrollToTurn: @escaping (TurnID) async -> Void
    ) -> some View {
        let holdsHistory = holdsTranscript
        let historyTail = sendTranscriptTail
        return VStack(spacing: 0) {
            if conversation.canChangeRetention {
                ConversationEmptyState(
                    isModelConfigured: isModelConfigured,
                    isTemporary: conversation.isTemporary,
                    layout: viewportLayout,
                    freeStart: freeStart,
                    onChooseModel: { modalPresentation = .sheet(.modelPicker) }
                )
            }
            earlierWindowBoundary
            let anchorIndex = renderedBlocks.firstIndex { $0.id == anchoredTurnID }
            let hasAnchor = latestSubmissionID != nil && submissionAnchor != nil && (anchoredQueuedMessage != nil || anchorIndex != nil)
            VStack(spacing: 0) {
                ForEach(Array(renderedBlocks.prefix(hasAnchor ? anchorIndex ?? renderedBlocks.count : renderedBlocks.count))) { block in
                    blockRow(block, latestCanvasBlockIDs: latestCanvasBlockIDs, recordsTail: !hasAnchor && block.id == renderedBlocks.last?.id)
                }
                if let queued = anchoredQueuedMessage {
                    activityRow(blocks: renderedBlocks)
                    turnEndingRow
                    followIntentRows
                    ForEach(conversation.queuedMessages.filter { $0.id != queued.id }) { queued in
                        queuedRow(queued)
                    }
                } else if !hasAnchor {
                    activityRow(blocks: renderedBlocks)
                    turnEndingRow
                    followIntentRows
                    queuedRows
                }
            }
            .scrollTargetLayout()
            .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { old, new in
                guard old != new, hasAnchor, let submissionID = latestSubmissionID else { return }
                scroller.preserveTurn(submissionID)
            }
            .visualEffect { content, geometry in
                content.offset(y: holdsHistory ? historyTail - geometry.frame(in: .global).maxY : 0)
            }
            if let submissionID = latestSubmissionID, hasAnchor {
                VStack(spacing: 0) {
                    if let queued = anchoredQueuedMessage {
                        queuedRow(queued, identified: false)
                    } else if let anchorIndex {
                        blockRow(
                            renderedBlocks[anchorIndex],
                            latestCanvasBlockIDs: latestCanvasBlockIDs,
                            identified: false,
                            recordsTail: anchorIndex == renderedBlocks.count - 1
                        )
                        ForEach(Array(renderedBlocks.dropFirst(anchorIndex + 1))) { block in
                            blockRow(block, latestCanvasBlockIDs: latestCanvasBlockIDs, identified: false, recordsTail: block.id == renderedBlocks.last?.id)
                        }
                        activityRow(blocks: renderedBlocks)
                        turnEndingRow
                        followIntentRows
                        queuedRows
                    }
                }
                .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { old, new in
                    viewportLayout.anchorContentHeight = new
                    guard new < old, viewportLayout.holdAnchorFloor(old) else { return }
                    Log.ui.info("ConversationUX.floor conversation=\(conversation.id) phase=hold anchorContent=\(Int(old))->\(Int(new)) floor=\(Int(viewportLayout.anchorFloor)) contentFloor=\(Int(viewportLayout.contentFloorHeight))")
                }
                .offset(y: sendRiseOffset)
                .animation(reduceMotion ? nil : ConversationSendHandoff.reveal) { $0.opacity(sendRiseOpacity) }
                .modifier(ViewportFloorFrame(layout: viewportLayout, includesAnchorFloor: true))
                .id(submissionID)
                .onGeometryChange(for: CGRect?.self) { geometry in
                    guard case .waitingForAnchor(let capture) = sendHandoff, capture.submissionID == submissionID else { return nil }
                    return geometry.frame(in: .global)
                } action: { frame in
                    guard let frame, latestSubmissionID == submissionID else { return }
                    sendHandoff.measure(frame: frame, submissionID: submissionID)
                }
                .onGeometryChange(for: CGFloat?.self) { geometry in
                    guard case .positioned(let capture, _, _) = sendHandoff, capture.submissionID == submissionID else { return nil }
                    return geometry.frame(in: .global).minY
                } action: { top in
                    guard let top, latestSubmissionID == submissionID,
                          case .positioned(let capture, _, let anchorTop) = sendHandoff,
                          capture.submissionID == submissionID else { return }
                    if abs(top - anchorTop) < 1 {
                        animateSendRise(submissionID)
                    } else {
                        scroller.preserveTurn(submissionID)
                    }
                }
                .task(id: submissionID) {
                    await Task.yield()
                    guard !Task.isCancelled else { return }
                    await scrollToTurn(submissionID)
                }
            }
            Color.clear
                .frame(height: 1)
        }
        .scrollTargetLayout()
        .padding(.horizontal, Theme.Spacing.md)
        .padding(.top, 6)
        .frame(maxWidth: .infinity)
        .frame(maxWidth: Theme.ContainerWidth.readable)
        .frame(maxWidth: .infinity)
        .modifier(ViewportFloorFrame(layout: viewportLayout))
        .contentShape(Rectangle())
        .background(KeyboardDismissPadding(padding: viewportLayout.composerHeight))
    }

    private func anchorBecameReady(
        _ anchorID: TurnID,
        anchorTop: CGFloat,
        sourceBlockIDs: [UUID],
        sourceStart: Int,
        total: Int
    ) async {
        guard latestSubmissionID == anchorID, let submissionAnchor,
              case .waitingForAnchor(let capture) = sendHandoff,
              capture.submissionID == anchorID else { return }

        let offset = risesFromComposer(capture) ? max(0, sendStartTop(capture.origin) - anchorTop) : 0
        sendHandoff = .positioned(capture, offset: offset, anchorTop: anchorTop)
        scroller.beginSendHandoff(anchorID)
        let blocks = conversation.blockOrdinals
        if capture.start == .composer,
           transcriptWindow.trim(above: submissionAnchor.id, in: sourceBlockIDs, startingAt: blocks.lowerBound + sourceStart, blocks: blocks) {
            logTranscriptWindow(reason: "trim", total: total)
        }
    }

    private func sendStartTop(_ origin: CGPoint) -> CGFloat {
        min(sendTranscriptTail, origin.y - ConversationTranscriptMetrics.blockSpacing)
    }

    private var sendRiseOffset: CGFloat {
        switch sendHandoff {
        case .waitingForAnchor(let capture):
            guard risesFromComposer(capture), !capture.frame.isNull else { return 0 }
            return max(0, sendStartTop(capture.origin) - capture.frame.minY)
        case .positioned(_, let offset, _): return offset
        case .idle, .animating: return 0
        }
    }

    private var sendRiseOpacity: Double {
        switch sendHandoff {
        case .waitingForAnchor(let capture) where reduceMotion || capture.frame.isNull: 0
        case .waitingForAnchor, .positioned: reduceMotion ? 1 : ConversationSendHandoff.revealStartOpacity
        case .idle, .animating: 1
        }
    }

    private func animateSendRise(_ submissionID: UUID) {
        guard case .positioned(let capture, let offset, _) = sendHandoff,
              capture.submissionID == submissionID else { return }
        Log.ui.info("ConversationUX.sendHandoff conversation=\(conversation.id) phase=animating submission=\(submissionID) start=\(capture.start.rawValue) rise=\(Int(offset))")
        withAnimation(reduceMotion ? nil : .spring(ConversationSendHandoff.rise), completionCriteria: .logicallyComplete) {
            sendHandoff = .animating(submissionID)
        } completion: {
            guard case .animating(let id) = sendHandoff, id == submissionID else { return }
            sendHandoff = .idle
            scroller.endSendHandoff(holdsTurn: anchoredQueuedMessage != nil)
            Log.ui.info("ConversationUX.sendHandoff conversation=\(conversation.id) phase=settled submission=\(submissionID)")
        }
        if anyInputFocused { prepareComposerSubmission() }
    }

    private var hasEarlierTranscript: Bool {
        transcriptWindow.hasEarlier(in: conversation.blockOrdinals) || conversation.history.hasOlder
    }

    private func revealEarlier(after phase: ScrollPhase) {
        let blocks = conversation.blockOrdinals
        guard transcriptWindow.hasEarlier(in: blocks),
              scroller.beginEarlierReveal(after: phase, windowStart: transcriptWindow.earlierStart(in: blocks)) else { return }
        transcriptWindow.revealEarlier(in: blocks)
        logTranscriptWindow(reason: "earlier", total: conversation.transcriptBlockCount)
    }

    private var earlierWindowBoundary: some View {
        ZStack {
            if hasEarlierTranscript {
                CellularAutomatonLoader.small
                    .accessibilityLabel("Loading earlier messages…")
            }
        }
            .frame(maxWidth: .infinity)
            .frame(height: hasEarlierTranscript ? 44 : 0)
    }

    private func logTranscriptWindow(reason: String, total: Int) {
        let range = transcriptWindow.range(in: conversation.blockOrdinals)
        Log.ui.info("ConversationUX.content conversation=\(conversation.id) reason=\(reason) range=\(range.lowerBound)..<\(range.upperBound) total=\(total) anchor=\(submissionAnchor?.id.uuidString ?? "none") busy=\(conversation.isBusy)")
    }

    private func inputBar(floatsTopStrip: Bool) -> some View {
        ConversationComposer(
            composer: composer,
            isEditingMessage: editedBlockID != nil,
            editDraft: editDraft,
            speech: speechInput,
            attachedServices: conversation.attachedServices,
            conversationFiles: conversationFiles,
            children: childConversations,
            repositories: conversation.remoteAgent?.repositories ?? [],
            onOpenRepository: presentRepository,
            onOpenChild: onOpenConversation,
            onDeleteChild: deleteChild,
            backgroundExecutions: conversation.backgroundExecutions,
            fieldFocused: $composerFocused,
            isFieldFocused: composerFocused,
            sessionID: conversation.id,
            isBusy: conversation.isBusy,
            floatsTopStrip: floatsTopStrip,
            isEmbedded: false,
            iconButtonSize: iconButtonSize,
            composerButtonSize: composerButtonSize,
            onOpenAttachment: { openAttachment($0) },
            onPasteImages: ingestPastedImages,
            onOpenService: presentServiceDetail,
            onRemoveService: removeService,
            onAttachmentChoice: handleAttachChoice,
            onServices: startServiceMention,
            onSubmitSkill: submitSkill,
            onPreparationIntent: { conversation.setModelPreparationIntent(hasLocalDefaultModel && $0) },
            onCancelEdit: { cancelEditing(reason: "user", keepFocus: true) },
            onSend: { send() },
            onStop: {
                Log.ui.info("ConversationPage.stop conversation=\(conversation.id) queued=\(conversation.queuedMessages.count)")
                editQueued(stopping: true)
            },
            onSpeechBegin: beginSpeech,
            onInputFrameChange: { composerInputFrame = $0 }
        )
        .equatable()
        .task(id: composerFocusRequestID) {
            guard let composerFocusRequestID else { return }
            await Task.yield()
            composerFocused = true
            Log.ui.info("ConversationUX.intent conversation=\(conversation.id) kind=focusRequest phase=applied request=\(composerFocusRequestID)")
            onComposerFocusRequestHandled(composerFocusRequestID)
        }
    }

    private func composerDock(floatsTopStrip: Bool) -> some View {
        composerBlock(floatsTopStrip: floatsTopStrip)
            .transition(.opacity.animation(Theme.Animation.quick))
            .overlay(alignment: .topTrailing) {
                ScrollToBottomControl(
                    isPresented: scroller.showsJumpButton,
                    composer: composer,
                    composerFocused: composerFocused,
                    isEditingMessage: editedBlockID != nil,
                    hasFiles: !conversationFiles.isEmpty,
                    hasAttachedServices: !conversation.attachedServices.isEmpty,
                    hasChildren: !conversation.childIDs.isEmpty,
                    hasRepositories: !(conversation.remoteAgent?.repositories ?? []).isEmpty,
                    floatsTopStrip: floatsTopStrip,
                    composerButtonSize: composerButtonSize
                ) {
                    scroller.rideToBottom()
                }
            }
    }

    private func promptDock(_ pending: Conversation.PendingPrompt) -> some View {
        ConversationPromptCard(
            pending: pending,
            conversation: conversation,
            showsLoader: sendHandoff == .idle,
            composerButtonSize: composerButtonSize,
            onCustomFocusChange: { choiceInputFocused = $0 }
        )
            .id(pending.id)
            .frame(maxWidth: .infinity)
            .fixedSize(horizontal: false, vertical: true)
            .background(
                Theme.Colors.conversationSurface,
                in: RoundedRectangle(cornerRadius: Theme.Radius.lg, style: .continuous)
            )
            .shadow(color: .black.opacity(0.08), radius: 16, y: 4)
            .padding(.horizontal, Theme.Spacing.md)
            .padding(.bottom, Theme.Spacing.sm)
            .overlay(alignment: .topTrailing) {
                ScrollToBottomButton(isPresented: scroller.showsJumpButton, composerButtonSize: composerButtonSize) {
                    scroller.rideToBottom()
                }
                    .offset(y: -Theme.Size.minimumTouchTarget - Theme.Spacing.xs)
            }
            .transition(.opacity.animation(Theme.Animation.quick))
            .onAppear {
                Log.ui.info("ConversationUX.promptDock conversation=\(conversation.id) prompt=\(pending.id) kind=\(pending.kind.rawValue) form=\(pending.form != nil) phase=presented")
            }
            .onDisappear {
                Log.ui.info("ConversationUX.promptDock conversation=\(conversation.id) prompt=\(pending.id) phase=dismissed")
            }
    }

    private var freeStart: ConversationEmptyState.FreeStart? {
        let offers = providerRegistry.clients(in: AppRegion.shared.region).compactMap { client -> (any ProviderClient, String, any SubscriptionAccount, Int)? in
            guard let offer = client.gettingStartedOffer, let model = offer.model, let account = client.subscriptionAccount else { return nil }
            return (client, model, account, offer.priority)
        }
        guard let (client, model, account, _) = offers.min(by: { $0.3 < $1.3 }) else { return nil }
        let name = client.displayName.hasSuffix(" API") ? String(client.displayName.dropLast(4)) : client.displayName
        return .init(providerName: name, isStarting: isStartingFree) {
            startFree(providerID: client.id, modelID: model, account: account)
        }
    }

    private func startFree(providerID: String, modelID: String, account: any SubscriptionAccount) {
        guard !isStartingFree else { return }
        isStartingFree = true
        Log.ui.info("ConversationPage.freeStart begin conversation=\(conversation.id) provider=\(providerID) signedIn=\(account.isSignedIn)")
        Task {
            defer { isStartingFree = false }
            do {
                if !account.isSignedIn {
                    let signedIn = try await account.login(using: SubscriptionAuthorizationPresenter(
                        oauth: { await OAuthWebLogin.present(authorizeURL: $0, redirectPrefix: $1) },
                        device: { await OAuthWebLogin.presentDevice(authorizeURL: $0, userCode: $1, poll: $2) }
                    ))
                    guard signedIn else {
                        Log.ui.info("ConversationPage.freeStart cancelled conversation=\(conversation.id) provider=\(providerID)")
                        return
                    }
                }
                if providerRegistry.canDiscoverModels(id: providerID) { try await providerRegistry.refreshModels(id: providerID) }
                let selected = try providerRegistry.resolveSelection(ModelSelection(providerID: providerID, modelID: modelID, reasoningEffort: nil))
                try providerRegistry.setDefaultModel(selected.selection)
                let status = conversation.requestModelSelection(selected)
                Log.ui.info("ConversationPage.freeStart selected conversation=\(conversation.id) provider=\(providerID) model=\(modelID) status=\(status)")
            } catch {
                Log.ui.error("ConversationPage.freeStart failed conversation=\(conversation.id) provider=\(providerID)", error: error)
                toast = Toast(message: (error as? ProviderClientError)?.message ?? error.localizedDescription, role: .error)
            }
        }
    }

    private func ensureModelAccess() -> Bool {
        guard !isModelConfigured || modelAccessNeedsAttention else { return true }
        Log.ui.info("ConversationPage.modelAccess blocked conversation=\(conversation.id) provider=\(conversation.modelSelection.providerID) reason=\(isModelConfigured ? "unavailable" : "unconfigured")")
        modalPresentation = .sheet(.modelPicker)
        return false
    }

    private var activeInteraction: Conversation.Interaction? {
        conversation.interaction
    }

    private func isAttached(_ control: ServiceControl) -> Bool {
        conversation.attachedServices.contains { $0.domain == control.domain }
    }

    private func resolveLoginControl(_ item: Conversation.PendingServiceControl?) async {
        guard let item,
              case .login(let domain, _) = item.control,
              let service = conversation.attachedService(domain: domain) else { return }
        Log.ui.info("ConversationPage.authProbe start conversation=\(conversation.id) domain=\(domain) state=\(service.loginState.rawValue)")
        await service.checkAccess(policy: .current, reason: .pendingLogin, preflight: item.accessPreflight)
        guard !Task.isCancelled else {
            Log.ui.info("ConversationPage.authProbe canceled conversation=\(conversation.id) domain=\(domain)")
            return
        }
        Log.ui.info("ConversationPage.authProbe done conversation=\(conversation.id) domain=\(domain) state=\(service.loginState.rawValue)")
        if service.loginState.isAuthenticated {
            conversation.resolveServiceControl(id: item.id, result: service.accessResult())
        } else {
            let result = await conversation.loginService(
                domain: domain,
                resumeAgent: false
            )
            conversation.resolveServiceControl(id: item.id, result: result)
        }
    }

    private func copyTranscript(blockCount: Int) {
        Task {
            do {
                let text = String(decoding: try await conversation.exportTranscript(), as: UTF8.self)
                UIPasteboard.general.string = text
                Haptics.impact(.copy)
                Log.ui.info("ConversationPage.copyTranscript conversation=\(conversation.id) blocks=\(blockCount) chars=\(text.count)")
                showCopiedToast()
            } catch {
                Log.ui.error("ConversationPage.copyTranscript conversation=\(conversation.id) encode failed", error: error)
            }
        }
    }

    fileprivate func copyMessage(_ text: String, blockId: UUID) {
        UIPasteboard.general.string = text
        Haptics.impact(.copy)
        Log.ui.info("ConversationPage.copyMessage conversation=\(conversation.id) block=\(blockId) chars=\(text.count)")
        copiedBlockId = blockId
        showCopiedToast()
    }

    private func showCopiedToast() {
        toast = Toast(message: L10n.string("Message copied", comment: "Toast shown after the user copies a conversation message to the clipboard."))
    }

    private var reviewRequestMilestone: Int? {
        guard allowsReviewRequest, isCurrentConversation(), scenePhase == .active,
              !conversation.isBusy, conversation.queuedMessages.isEmpty,
              conversation.notice.errorMessage == nil,
              modalPresentation == nil, alertPresentation == nil,
              navigationFile == nil, navigationSkill == nil,
              !composerFocused, !webInputFocused, !choiceInputFocused,
              !speechInput.isPresented, editedBlockID == nil,
              composer.attributedDraft.characters.isEmpty else { return nil }
        return ConversationReview.eligibleMilestone(in: conversation)
    }

    private func send() {
        if editedBlockID == nil, let url = composer.websiteURL {
            openWebsite(url)
            return
        }
        guard ensureModelAccess() else { return }
        if let editedBlockID {
            commitEdit(blockID: editedBlockID)
            return
        }
        submitDraft()
    }

    private func submitDraft(skillInvocation: UserSkillInvocation? = nil) {
        if composer.needsPublishing { prepareComposerSubmission() }
        Task {
            do {
                guard let message = try await composer.takeMessage(in: conversation, text: skillInvocation?.expandedIntent) else { return }
                enqueue(message, skillInvocation: skillInvocation)
            } catch {
                Log.ui.error("ConversationPage.send failed conversation=\(conversation.id)", error: error)
                showAttachmentError(error)
            }
        }
    }

    private func beginSpeech(_ trigger: ConversationSpeechInput.Trigger) {
        guard !composer.isImporting, !speechInput.isPresented else { return }
        let draftID = composer.draftID
        let draft = composer.attributedDraft
        let destination: ConversationSpeechInput.Destination = composer.isEmpty ? .send : .draft
        composer.setAttachmentMenuPresented(false)
        speechInput.begin(trigger, destination: destination) { outcome in
            let unchanged = composer.draftID == draftID && composer.attributedDraft == draft
            composer.appendDictation(outcome.text)
            guard case .finished = outcome else {
                speechInput.notice = Toast(
                    message: L10n.string("Nothing was sent. Your words are in the draft.", comment: "Notice shown when voice input stops early and the recognized words are kept as a draft."),
                    duration: 5
                )
                return
            }
            guard destination == .send else { return }
            guard unchanged else {
                speechInput.notice = Toast(
                    message: L10n.string("Nothing was sent. Your words are in the draft.", comment: "Notice shown when voice input stops early and the recognized words are kept as a draft."),
                    duration: 5
                )
                return
            }
            if let invocation = composer.slashInvocation {
                submitSkill(invocation.skill, argument: invocation.argument)
            } else {
                composer.delayStopControl()
                send()
            }
        }
    }

    private func prepareComposerSubmission() {
        composerFocused = false
        UIApplication.shared.sendAction(#selector(UIResponder.resignFirstResponder), to: nil, from: nil, for: nil)
    }

    private func enqueue(_ message: ConversationComposerModel.Message, skillInvocation: UserSkillInvocation? = nil) {
        let receipt = conversation.send(
            message.text,
            attachments: message.attachments,
            skillInvocation: skillInvocation
        )
        holdForSend(receipt)
        Log.ui.info("ConversationPage.send conversation=\(conversation.id) draft=\(message.id) submission=\(receipt.id) disposition=\(receipt.disposition.rawValue) chars=\(message.text.count) attachments=\(message.attachments.count)")
    }

    private func releaseAnchorFloor(reason: String) {
        guard let released = viewportLayout.releaseAnchorFloor() else { return }
        Log.ui.info("ConversationUX.floor conversation=\(conversation.id) phase=release reason=\(reason) released=\(Int(released)) floor=\(Int(viewportLayout.anchorFloor))")
    }

    private func anchorSubmission(_ id: UUID?) {
        if id != latestSubmissionID { releaseAnchorFloor(reason: "anchor") }
        latestSubmissionID = id
        guard let handoffID = sendHandoff.submissionID, handoffID != id else { return }
        Log.ui.info("ConversationUX.sendHandoff conversation=\(conversation.id) phase=superseded submission=\(handoffID) anchor=\(id?.uuidString ?? "none")")
        resetSendHandoff()
    }

    private func expireSendHandoff() async {
        guard let submissionID = sendHandoff.submissionID else { return }
        do {
            try await Task.sleep(for: ConversationSendHandoff.deadline)
        } catch {
            return
        }
        switch sendHandoff {
        case .waitingForAnchor(let capture) where capture.submissionID == submissionID,
             .positioned(let capture, _, _) where capture.submissionID == submissionID:
            Log.ui.warning("ConversationUX.sendHandoff conversation=\(conversation.id) phase=timeout submission=\(submissionID) state=\(sendHandoff.label)")
            resetSendHandoff()
        case .idle, .waitingForAnchor, .positioned, .animating:
            break
        }
    }

    private func resetSendHandoff() {
        sendHandoff = .idle
        scroller.cancelSendHandoff()
    }

    private func holdForSend(_ receipt: Conversation.SubmissionReceipt, start: ConversationSendHandoff.Start? = nil) {
        releaseAnchorFloor(reason: "send")
        sendTranscriptTail = viewportLayout.transcriptTail
        latestSubmissionID = receipt.id
        let origin = composerInputFrame.origin
        let start = start ?? (sendTranscriptTail <= origin.y ? .composer : .history)
        sendHandoff = .waitingForAnchor(.init(submissionID: receipt.id, origin: origin, start: start))
        scroller.holdForSend(receipt.id)
    }

    private func submitSkill(_ skill: Skill, argument: String) {
        guard ensureModelAccess() else { return }
        Log.ui.info("ConversationComposer.skillSelect conversation=\(conversation.id) name=\(skill.name) services=\(skill.services.count)")
        if conversation.attachServiceDomains(skill.services) {
            Haptics.impact(.serviceAttached)
        }
        Log.ui.info("ConversationComposer.skillSubmit conversation=\(conversation.id) name=\(skill.name) argumentChars=\(argument.count)")
        let invocation = UserSkillInvocation(skill: skill, argument: argument)
        composer.delayStopControl()
        submitDraft(skillInvocation: invocation)
    }

    private func beginEditing(_ block: Block) {
        guard case let .userText(text, _) = block.kind else { return }
        Log.ui.info("ConversationPage.beginEditing conversation=\(conversation.id) block=\(block.id) chars=\(text.count)")
        composer.setAttachmentMenuPresented(false)
        withAnimation(reduceMotion ? nil : Theme.Animation.handoff, completionCriteria: .logicallyComplete) {
            messageEditing = .editing(blockID: block.id, draft: AttributedString(text))
        } completion: {
            composerFocused = true
        }
    }

    private func editQueued(stopping: Bool = false) {
        Log.ui.info("ConversationPage.editQueued conversation=\(conversation.id) queued=\(conversation.queuedMessages.count) stopping=\(stopping)")
        Task {
            switch await conversation.withdrawQueued(stopping: stopping) {
            case .withdrawn(let text, let attachments):
                cancelEditing(reason: "editQueued", keepFocus: false)
                composer.restore(text: text, attachments: attachments)
                composerFocused = true
            case .delivered where stopping, .unavailable where stopping:
                break
            case .delivered:
                toast = Toast(message: String(localized: "Ox already read your queued messages.", comment: "Shown when the user tries to edit messages sent while the agent was working, but the agent has already read them."))
            case .unavailable:
                toast = Toast(message: String(localized: "Queued messages can’t be edited right now.", comment: "Shown when messages sent while the agent was working could not be taken back for editing."), role: .error)
            }
        }
    }

    private func commitEdit(blockID: UUID) {
        let trimmed = String(messageEditing.draft.characters).trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        Log.ui.info("ConversationPage.commitEdit conversation=\(conversation.id) block=\(blockID) chars=\(trimmed.count)")
        prepareComposerSubmission()
        withAnimation(reduceMotion ? nil : Theme.Animation.handoff, completionCriteria: .logicallyComplete) {
            messageEditing = .inactive
        } completion: {
            Task { anchorSubmission(await conversation.editAndRerun(at: blockID, newText: trimmed)?.receipt.id) }
        }
    }

    private func cancelEditing(reason: String, keepFocus: Bool) {
        guard let editedBlockID else { return }
        Log.ui.info("ConversationPage.cancelEditing conversation=\(conversation.id) block=\(editedBlockID) reason=\(reason)")
        withAnimation(reduceMotion ? nil : Theme.Animation.handoff, completionCriteria: .logicallyComplete) {
            messageEditing = .inactive
        } completion: {
            if keepFocus { composerFocused = true }
        }
    }

    private func openAttachment(_ att: FileItem) {
        Log.ui.info("ConversationPage.openAttachment conversation=\(conversation.id) kind=\(att.kind.rawValue) name=\(att.displayName)")
        navigationFile = att
    }

    private func openSkill(_ skill: Skill) {
        Skills.shared.refresh()
        let current = Skills.shared.skill(named: skill.name) ?? skill
        guard current.owner != .system else { return }
        navigationSkill = SkillDraft(current)
        Log.ui.info("ConversationPage.skillNavigation select conversation=\(conversation.id) name=\(current.name)")
    }

    private func openLink(_ url: URL) {
        switch ConversationLinkDestination(url) {
        case .web(let url), .external(let url):
            if !LinkOpener.open(url: url, serviceManager: serviceManager, onFailure: {
                toast = Toast(message: String(localized: "This link could not be opened."))
            }) {
                toast = Toast(message: String(localized: "This link could not be opened."))
            }
        case .conversationFile(let filename):
            guard let file = conversationFiles.first(where: {
                $0.fileName.caseInsensitiveCompare(filename) == .orderedSame
                    || $0.displayName.caseInsensitiveCompare(filename) == .orderedSame
            }) else {
                Log.ui.warning("ConversationPage.openLink disposition=missing-file filename=\(filename)")
                toast = Toast(message: String(localized: "This file was removed."))
                return
            }
            Log.ui.info("ConversationPage.openLink disposition=file filename=\(file.fileName)")
            openAttachment(file)
        case .file(let path):
            Task {
                guard let file = await conversation.messageFile(path: path), file.exists else {
                    Log.ui.warning("ConversationPage.openLink disposition=removed-file path=\(path)")
                    toast = Toast(message: String(localized: "This file was removed."))
                    return
                }
                Log.ui.info("ConversationPage.openLink disposition=file filename=\(file.fileName)")
                openAttachment(file)
            }
        case .unsupported(let url):
            Log.ui.warning("ConversationPage.openLink disposition=unsupported url=\(LogPrivacy.url(url.absoluteString))")
            toast = Toast(message: String(localized: "This link is not supported."))
        }
    }

    private func beginRenamingFile(_ file: FileItem) {
        fileMutation = .rename(file)
    }

    private func renameFile(_ file: FileItem, to newFilename: String) {
        Task {
            do {
                let renamed = try await onRenameFile(file, newFilename)
                fileRevision += 1
                Log.ui.info("ConversationPage.renameFile conversation=\(conversation.id) from=\(file.fileName) to=\(renamed.fileName)")
            } catch {
                Log.ui.error("ConversationPage.renameFile conversation=\(conversation.id) from=\(file.fileName)", error: error)
                fileMutation = .renameFailed(error.localizedDescription)
            }
        }
    }

    private func deleteFile(_ file: FileItem) {
        Task {
            do {
                try await onDeleteFile(file)
                fileRevision += 1
                Log.ui.info("ConversationPage.deleteFile conversation=\(conversation.id) file=\(file.fileName)")
            } catch {
                Log.ui.error("ConversationPage.deleteFile conversation=\(conversation.id) file=\(file.fileName)", error: error)
                fileMutation = .deleteFailed(error.localizedDescription)
            }
        }
    }

    private func importAttachment(named name: String, source: String, operation: @escaping @Sendable () async throws -> FileImporter.Draft) {
        importStagedAttachment(named: name, source: source) { try FileImporter.stage(try await operation()) }
    }

    private func importStagedAttachment(named name: String, source: String, operation: @escaping @Sendable () async throws -> FileImporter.StagedFile) {
        composer.importAttachment(named: name, operation: {
            try await Task.detached(priority: .userInitiated) {
                try await operation()
            }.value
        }) { error in
            Log.ui.error("ConversationPage.attach \(source)", error: error)
            showAttachmentError(error)
        }
    }

    private func ingestPhotoItems(_ items: [PhotosPickerItem]) {
        for item in items {
            if item.supportedContentTypes.contains(where: { $0.conforms(to: .movie) }) {
                importStagedAttachment(named: "Video", source: "video") {
                    guard let movie = try await item.loadTransferable(type: PickedMovie.self) else { throw FileError.unsupportedType("Video") }
                    return movie.staged
                }
                continue
            }
            let suggested = item.itemIdentifier.map { "Photo-\($0.prefix(6)).jpg" } ?? "Photo.jpg"
            importAttachment(named: suggested, source: "photo") {
                guard let data = try await item.loadTransferable(type: Data.self) else {
                    throw FileError.imageDecodeFailed
                }
                return try FileImporter.imageDataDraft(data, suggestedName: suggested)
            }
        }
    }

    private func ingestCameraImage(_ image: UIImage) {
        importAttachment(named: "Camera.jpg", source: "camera") {
            try FileImporter.imageDraft(image, suggestedName: "Camera.jpg")
        }
    }

    private func ingestPastedImages(_ images: [PastedComposerImage]) {
        for image in images {
            importAttachment(named: image.suggestedName, source: "pastedImage") {
                switch image.content {
                case .data(let data):
                    try FileImporter.imageDataDraft(data, suggestedName: image.suggestedName)
                case .image(let value):
                    try FileImporter.imageDraft(value, suggestedName: image.suggestedName)
                }
            }
        }
    }

    private func ingestFileURLs(_ urls: [URL]) {
        for url in urls {
            importStagedAttachment(named: url.lastPathComponent, source: "file") {
                let scoped = url.startAccessingSecurityScopedResource()
                defer { if scoped { url.stopAccessingSecurityScopedResource() } }
                return try FileImporter.stage(fileAt: url)
            }
        }
    }

    private func showAttachmentError(_ error: Error) {
        showAttachmentError(error.localizedDescription)
    }

    private func showAttachmentError(_ message: String) {
        toast = Toast(message: message, role: .error)
    }
}

private struct PickedMovie: Transferable {
    let staged: FileImporter.StagedFile

    static var transferRepresentation: some TransferRepresentation {
        FileRepresentation(importedContentType: .movie) { received in
            PickedMovie(staged: try FileImporter.stage(fileAt: received.file))
        }
    }
}

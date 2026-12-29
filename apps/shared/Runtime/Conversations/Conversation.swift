import Foundation
import WebKit
import Observation
import os

@MainActor
@Observable
final class Conversation: Identifiable {
    private(set) var id: UUID
    let createdAt: Date
    let parentID: UUID?
    let javaScriptOutputs = JavaScriptOutputStore()
    var appFileRevisions: [String: String] = [:]
    @ObservationIgnored var userBrowseHost: String?
    @ObservationIgnored var remoteSession: RemoteSession?
    @ObservationIgnored var remoteLink: RemoteLink?
    @ObservationIgnored var remoteLinkReveal: Task<Void, Never>?
    var presentedRemoteLink: RemoteLink?
    @ObservationIgnored var preparedConfiguration: AgentConfiguration?
    @ObservationIgnored private(set) var durableBinding = DurableBinding.detached
    var durablePreparation: Task<Void, Error>? {
        switch durableBinding {
        case .deferred(let start):
            let task = start()
            durableBinding = .preparing(task, route: nil)
            Log.session.info("Conversation.durablePreparation started id=\(id)")
            return task
        case .preparing(let task, _):
            return task
        case .detached, .attached:
            return nil
        }
    }
    func bindDurably(deferred: Bool, _ start: @escaping @MainActor () -> Task<Void, Error>) {
        durableBinding = deferred ? .deferred(start) : .preparing(start(), route: durableRoute)
    }
    func finishDurablePreparation() {
        durableBinding = durableRoute.map(DurableBinding.attached) ?? .detached
    }
    var isUnsentDraft: Bool {
        !isTemporary && transcript.isEmpty && (storedTurns ?? []).isEmpty && history.partial == nil && queuedMessages.isEmpty && !isBusy
            && parentID == nil
    }
    var holdsOnlyScriptRuns: Bool {
        guard !isTemporary, !isBusy, parentID == nil, childIDs.isEmpty, customTitle == nil, !isFavorite,
              history.partial == nil, queuedMessages.isEmpty, !turns.isEmpty else { return false }
        return (turns + (storedTurns ?? [])).allSatisfy { turn in
            guard case .agent(let agent, _) = turn else { return false }
            return agent.steps.allSatisfy { step in
                guard case .execute(let execution) = step.kind else { return false }
                return execution.effects.allSatisfy { effect in
                    switch effect {
                    case .invocation, .progress: true
                    default: false
                    }
                }
            }
        }
    }
    let providerSessionID: UUID

    func installDurableRoute(_ route: DurableConversationRoute?) throws {
        guard durableRoute == nil || !isBusy else { throw RuntimeError.bridge("Conversation worker is still running") }
        if let reference = route?.reference {
            guard reference.profileID == scope.profileID else { throw RuntimeError.bridge("Conversation belongs to another Profile") }
            let previousID = id
            id = reference.compatibilityID.rawValue
            if isSelected, previousID != id {
                serviceManager.removeAttachedServices(for: previousID)
                serviceManager.setAttachedServices(serviceAttachments.loadedServices, for: id)
            }
        }
        if case .preparing(let task, _) = durableBinding { durableBinding = .preparing(task, route: route) }
        else { durableBinding = route.map(DurableBinding.attached) ?? .detached }
        if route != nil { resumeRemoteRun() }
    }
    @ObservationIgnored private var modelPreparationTask: Task<Void, Never>?
    @ObservationIgnored private var modelPreparationIntent = false
    @ObservationIgnored private var memorySnapshot: String?
    @ObservationIgnored private var pendingContextCompactions: [ContextCompaction] = []
    @ObservationIgnored private var openingSubmission: SubmissionReceipt?

    private(set) var client: any ProviderClient
    private(set) var model: ProviderModel
    private(set) var modelSelection: ModelSelection
    private(set) var modelSelectionChange: ModelSelectionChange?
    private(set) var followIntents: [FollowIntent] = []

    func publishFollowIntents(_ intents: [FollowIntent]) {
        followIntents = intents
    }

    var region: LLMRegion { modelSelection.region }
    let presentations: AppPresentations
    let repository: ProfileRepository
    let scope: ProfileScope
    let skillSession = SkillSession()
    let serviceManager: ServiceManager
    let fileMutationCoordinator = FileMutationCoordinator.shared
    let retention: ConversationRetention
    var remoteAgent: RemoteAgentBinding? { didSet { if remoteAgent != oldValue { onPersistableChange?() } } }

    var isTemporary: Bool { retention != .persisted }
    var presentsInteractions: Bool { retention != .scratch }
    var canChangeRetention: Bool { transcript.isEmpty && queuedMessages.isEmpty && !isBusy }

    func switchModel(to client: any ProviderClient, model: ProviderModel, selection: ModelSelection) {
        cancelModelSelectionChange()
        self.client = client
        self.model = model
        publishFollowIntents([])
        modelSelection = ModelSelection(
            region: selection.region,
            providerID: client.id,
            modelID: model.id,
            reasoningEffort: model.selectedReasoningEffort
        )
        preparedConfiguration = nil
        scheduleModelPreparation()
        Log.session.info("Conversation.switchModel id=\(id) -> client=\(client.id) model=\(model.id) reasoning=\(model.selectedReasoningEffort ?? "unavailable") region=\(selection.region.rawValue)")
        onPersistableChange?()
    }

    func requestModelSelection(_ selected: ProviderRegistry.SelectedModel) -> String {
        let selection = selected.selection
        if selection == modelSelection {
            cancelModelSelectionChange()
            modelSelectionChange = .applied(selection)
            return "applied"
        }
        if let run = activeRun {
            modelSelectionChange = .pending(selection, run.id)
            Log.session.info("Conversation.modelChange pending id=\(id) provider=\(selection.providerID) model=\(selection.modelID)")
            return "pending"
        }
        switchModel(to: selected.client, model: selected.model, selection: selection)
        modelSelectionChange = .applied(selection)
        return "applied"
    }

    private func cancelModelSelectionChange() {
        guard let selection = modelSelectionChange?.pendingSelection else { return }
        modelSelectionChange = .cancelled(selection)
        Log.session.info("Conversation.modelChange cancelled id=\(id) provider=\(selection.providerID) model=\(selection.modelID)")
    }

    private func settleModelSelectionChange(runID: RunID, succeeded: Bool) {
        guard case let .pending(selection, owner) = modelSelectionChange, owner == runID else { return }
        guard succeeded else { cancelModelSelectionChange(); return }
        do {
            let selected = try ProviderRegistry.shared.resolveSelection(selection)
            modelSelectionChange = .applied(selected.selection)
            switchModel(to: selected.client, model: selected.model, selection: selected.selection)
            Log.session.info("Conversation.modelChange applied id=\(id) provider=\(selection.providerID) model=\(selection.modelID)")
        } catch {
            modelSelectionChange = .failed(selection, error.localizedDescription)
            notice = .outsideTurn(error.localizedDescription)
            Log.session.error("Conversation.modelChange failed id=\(id)", error: error)
        }
    }

    func setModelPreparationIntent(_ active: Bool) {
        guard modelPreparationIntent != active else { return }
        modelPreparationIntent = active
        if client.preparationRequiresPrompt || (active && modelPreparationTask == nil) { scheduleModelPreparation() }
    }

    func suspendModelPreparation() {
        modelPreparationTask?.cancel()
        modelPreparationTask = nil
    }

    func resumeAfterForeground() {
        guard execution.foregroundExecutionAvailable else { return }
        if let runID = backgroundExpiredRun {
            backgroundExpiredRun = nil
            Log.session.info("Conversation.resumeAfterBackgroundExpiry id=\(id) run=\(runID.rawValue)")
            enqueueSystemEvent(.object(["type": .string("backgroundInterrupted")]), source: .backgroundInterrupted)
        }
        startWorker()
        scheduleModelPreparation()
    }

    private func scheduleModelPreparation() {
        suspendModelPreparation()
        guard isSelected, !isBusy, execution.foregroundExecutionAvailable else { return }
        modelPreparationTask = Task { @MainActor [weak self] in
            defer { if !Task.isCancelled { self?.modelPreparationTask = nil } }
            guard !Task.isCancelled, let self, self.isSelected, self.execution.foregroundExecutionAvailable else { return }
            let client = self.client
            let model = self.model
            let authenticationStarted = ContinuousClock.now
            let authenticationOutcome = await client.prepareAuthentication()
            guard !Task.isCancelled else { return }
            let authenticationMs = TurnLatencyTrace.milliseconds(authenticationStarted.duration(to: .now))
            Log.perf.info("LLM.auth.prepare conversation=\(self.id) client=\(client.id) model=\(model.id) outcome=\(authenticationOutcome.rawValue) durationMs=\(authenticationMs)")
            guard !client.preparationRequiresPrompt || self.modelPreparationIntent else { return }
            let systemPrompt: String?
            let tools: [any AgentTool]
            do {
                if client.preparationRequiresPrompt {
                    let configuration = self.agentConfiguration(client: client, model: model)
                    systemPrompt = try await self.renderPrompt(configuration: configuration).rendered
                    tools = configuration.tools
                } else {
                    systemPrompt = nil
                    tools = []
                }
                try Task.checkCancellation()
                guard execution.foregroundExecutionAvailable else { return }
            } catch {
                if !Task.isCancelled { Log.agent.warning("LLM.prepare context unavailable conversation=\(self.id)", error: error) }
                return
            }
            let fingerprint = promptCacheKey(model: model, systemPrompt: systemPrompt, tools: tools)
            let started = Date()
            let outcome = await client.prepare(
                model: model,
                systemPrompt: systemPrompt,
                tools: tools,
                sessionID: self.providerSessionID.uuidString
            )
            guard !Task.isCancelled else { return }
            let elapsed = Int(Date().timeIntervalSince(started) * 1_000)
            Log.perf.info("LLM.prepare conversation=\(self.id) client=\(client.id) model=\(model.id) outcome=\(outcome.rawValue) ms=\(elapsed) prompt=\(client.preparationRequiresPrompt ? "required" : "skipped") fingerprint=\(fingerprint)")
        }
    }

    @ObservationIgnored private lazy var serviceAttachments = ConversationServiceAttachments(
        conversation: self,
        cancelInteractions: { [unowned self] domains in interactions.cancelServiceInteractions(domains: domains) },
        resumeAgent: { [unowned self] event, source in enqueueSystemEvent(event, source: source) }
    )
    var attachedServices: [Service] { serviceAttachments.services }
    @ObservationIgnored private lazy var interactions = ConversationInteractionGate(
        conversation: self,
        feedback: feedback,
        present: { [unowned self] interaction in
            replaceRunPhase(.awaiting(interaction))
            pauseBackgroundLease()
        },
        settle: { [unowned self] in
            replaceRunPhase(.thinking)
            startBackgroundExecution()
        },
        dismiss: { [unowned self] in
            if interaction != nil { replaceRunPhase(.thinking) }
        },
        answered: { [unowned self] in markActivity() }
    )

    var interaction: Interaction? { interactions.interaction }

    var pendingServiceControl: PendingServiceControl? {
        guard case .serviceControl(let control) = interaction else { return nil }
        return control
    }

    private(set) var monoRepositoryHash: String?
    @ObservationIgnored private var serviceSourceVersions: [String: String]?

    private(set) var isSelected = false
    private(set) var isTranscriptVisible = false
    private(set) var hasUnreadResponse = false
    func select() {
        guard !isSelected else { return }
        Signpost.poi.emitEvent("Conversation open")
        isSelected = true
        serviceManager.setAttachedServices(serviceAttachments.loadedServices, for: id)
        for service in attachedServices {
            Task { _ = await service.loadManifest(reason: .attach) }
        }
        Log.session.info("Conversation.selection id=\(id) selected=true busy=\(isBusy)")
        stream.setVisible(true)
        scheduleModelPreparation()
        backgroundExecutions.refresh()
    }

    func setTranscriptVisible(_ visible: Bool) {
        isTranscriptVisible = visible
        if visible { markResponseRead(source: "transcript") }
    }

    func markResponseRead(source: String) {
        guard hasUnreadResponse else { return }
        hasUnreadResponse = false
        Log.session.info("Conversation.read id=\(id) source=\(source)")
        onPersistableChange?()
    }

    func deselect() {
        guard isSelected else { return }
        isSelected = false
        serviceManager.removeAttachedServices(for: id)
        Log.session.info("Conversation.selection id=\(id) selected=false busy=\(isBusy)")
        setTranscriptVisible(false)
        modelPreparationTask?.cancel()
        modelPreparationTask = nil
        stream.setVisible(false)
    }

    func release(cancelling: Bool = true) {
        onPersistableChange = nil
        onPrivateDataTemporaryContinuation = nil
        modelPreparationIntent = false
        modelPreparationTask?.cancel()
        modelPreparationTask = nil
        deselect()
        serviceManager.browserActionSessions.closeSession(for: id)
        serviceManager.browserSessions.close(scopeID: id)
        if cancelling { startedDurablePreparation?.cancel(); cancelAll() }
        if isTemporary { Task { await ProfileProtocol.releaseDurableTemporaryConversation(self) } }
        SecretInputs.clear(scope: id)
    }

    var customTitle: String?

    var isFavorite = false

    private(set) var childIDs: [UUID] = []

    func addChild(_ childID: UUID) {
        guard !childIDs.contains(childID) else { return }
        childIDs.append(childID)
        Log.session.info("Conversation.addChild id=\(id) child=\(childID) count=\(childIDs.count)")
        onPersistableChange?()
    }

    func removeChild(_ childID: UUID) {
        guard let index = childIDs.firstIndex(of: childID) else { return }
        childIDs.remove(at: index)
        Log.session.info("Conversation.removeChild id=\(id) child=\(childID) count=\(childIDs.count)")
        onPersistableChange?()
    }

    func setFavorite(_ favorite: Bool) {
        guard isFavorite != favorite else { return }
        isFavorite = favorite
        Log.session.info("Conversation.setFavorite id=\(id) favorite=\(favorite)")
        onPersistableChange?()
    }

    var title: String {
        if let customTitle, !customTitle.isEmpty { return customTitle }
        if history.hasOlder { return metadata.displayTitle }
        for block in transcript {
            if case let .userText(s, _) = block.kind {
                let t = s.trimmingCharacters(in: .whitespacesAndNewlines)
                if !t.isEmpty { return String(t.prefix(60)) }
            }
            if case let .userSkill(invocation, _) = block.kind {
                return String(invocation.displayTitle.prefix(60))
            }
        }
        return "New conversation"
    }

    func rename(to newTitle: String) {
        let trimmed = newTitle.trimmingCharacters(in: .whitespacesAndNewlines)
        customTitle = trimmed.isEmpty ? nil : String(trimmed.prefix(60))
        Log.session.info("Conversation.rename id=\(id) custom=\(customTitle != nil)")
        onPersistableChange?()
    }

    var latestAgentConversationTitle: String? { document.latestAgentRenamedTitle }

    @ObservationIgnored let virtualMachine: VirtualMachine

    func runDebugSnippet(_ source: String) async throws -> VirtualMachineOutput {
        guard !isBusy else {
            defer { settleIdleTurn() }
            return try await virtualMachine.run(source: source, bridge: self)
        }
        let runID = RunID()
        let task = Task { @MainActor [weak self] in
            guard let self else { throw CancellationError() }
            defer { finishDebugRun(runID) }
            return try await virtualMachine.run(source: source, bridge: self)
        }
        let cancellableRun = Task {
            await withTaskCancellationHandler { _ = try? await task.value } onCancel: { task.cancel() }
        }
        activeRun = Run(id: runID, task: cancellableRun, phase: .thinking, activeSubmission: nil)
        Log.session.info("Conversation.debugRun start id=\(id) run=\(runID.rawValue.uuidString.prefix(8))")
        return try await withTaskCancellationHandler { try await task.value } onCancel: { task.cancel() }
    }

    private func finishDebugRun(_ runID: RunID) {
        guard activeRun?.id == runID else { return }
        activeRun = nil
        settleIdleTurn()
        Log.session.info("Conversation.debugRun finish id=\(id) run=\(runID.rawValue.uuidString.prefix(8))")
        if !submissions.isEmpty { startWorker() }
    }

    private(set) var notice = Notice.none

    private var handoffSession: ServiceHandoffSession?
    @ObservationIgnored private var handoffWaiters: [CheckedContinuation<Void, Never>] = []

    var activity: Activity {
        let control: ServiceControl?
        switch interaction {
        case .prompt(let prompt):
            return .running(.awaiting(prompt.kind == .permission ? .approval : .reply))
        case .serviceControl(let pending):
            control = pending.control
        case nil:
            if let handoffSession, handoffSession.control == nil {
                return .running(.awaiting(.reply))
            }
            control = handoffSession?.control
        }
        if let control {
            switch control {
            case .login: return .running(.awaiting(.login))
            case .botControl: return .running(.awaiting(.verification))
            case .payment: return .running(.awaiting(.payment))
            }
        }
        switch activeRun {
        case nil:
            switch turnEnding {
            case .stopped: return .idle(.stopped)
            case .failed: return .idle(.failed)
            case nil: return .idle(hasUnreadResponse ? .unread : .read)
            }
        case .some(let run):
            switch run.phase {
            case .preparing, .thinking, .awaiting:
                return .running(.thinking)
            case .streaming, .finishing:
                return .running(.streaming)
            }
        }
    }

    var thinkingActivity: ThinkingActivity? {
        guard activity.isThinking || presentedRemoteLink != nil,
              document.hasOpenAgentTurn,
              let turnID = document.lastAgentTurnID else { return nil }
        return ThinkingActivity(turnID: turnID, startedAt: document.currentAgentTurnAt)
    }

    @ObservationIgnored private var standaloneServiceInvocations: [UUID: StepID] = [:]
    @ObservationIgnored var importedMCPFileDigests: Set<String> = []

    var serviceOperations: ServiceOperations {
        ServiceOperations(
            serviceManager: serviceManager,
            conversationOwner: .conversation(id),
            resolveConversationAttachments: { [unowned self] refs in
                try await websiteConversationAttachments(refs)
            },
            resolveService: { [unowned self] domain in
                try await serviceAttachments.resolveService(domain)
            },
            resolveAction: { [unowned self] name in try await serviceAttachments.target(name, label: "ox.service.invoke") },
            setServiceAttached: { [unowned self] domain, attached in
                if attached { _ = serviceAttachments.attach(domains: [domain]) }
                else { serviceAttachments.detach(domain: domain) }
            },
            attachedDomains: { [unowned self] in Set(attachedServices.map(\.domain)) },
            approve: { [unowned self] action, defaultPolicy, args, purpose, prompt in
                try await requireApproval(
                    action: action,
                    defaultPolicy: defaultPolicy,
                    args: args,
                    purpose: purpose,
                    prompt: prompt
                )
            },
            presentControl: { [unowned self] control, _ in
                let pending = embedServiceControl(control)
                if let present = presentations.serviceControl {
                    return await present(self, control)
                }
                return await interactions.waitForServiceControl(pending)
            },
            readMCPFile: { [unowned self] path, purpose in
                guard StorageRoot.currentScope == scope else { throw RuntimeError.bridge("MCP file belongs to a stale Profile scope") }
                try await requireApproval(action: Actions.fsRead, args: ["path": path], purpose: purpose)
                let media = try await fileSystemMedia(path: path)
                try Task.checkCancellation()
                guard StorageRoot.currentScope == scope else { throw RuntimeError.bridge("MCP file belongs to a stale Profile scope") }
                guard media.data.count <= RemoteMCPAttachments.maximumBytes else { throw RemoteMCPError.protocolError("file exceeds the 2 MiB transfer limit") }
                return media.data
            },
            receiveFiles: { [unowned self] in try await importRemoteMCPFiles($0) },
            serviceChanged: { [unowned self] domain in
                let replacement = serviceManager.service(domain: domain)
                setAttachedServices(attachedServices.compactMap { $0.domain == domain ? replacement : $0 })
            },
            begin: { [unowned self] name, args, purpose in
                let execution = ensureExecutionContext()
                let invocation = Execution.$currentID.withValue(execution.id) {
                    appendInvocation(name: name, purpose: purpose, args: args)
                }
                if execution.standalone { standaloneServiceInvocations[invocation] = execution.id }
                return invocation
            },
            finish: { [unowned self] invocation, result in
                let standalone = standaloneServiceInvocations.removeValue(forKey: invocation)
                switch result {
                case .success(let value):
                    resolveInvocation(invocationID: invocation, outcome: .succeeded(value))
                    if let standalone { finishStandaloneExecution(standalone) }
                case .failure(let error):
                    resolveInvocation(invocationID: invocation, outcome: .failed(error.localizedDescription))
                    if let standalone { finishStandaloneExecution(standalone, output: error.localizedDescription, isError: true) }
                }
            },
            native: nativeServiceOperations,
            presentServiceHandoff: { [weak self] service, page, session in
                guard let self else { return .failed }
                guard presentsInteractions || presentations.browser != nil else {
                    Log.session.warning("Conversation.handoff refused id=\(id) domain=\(service.domain) reason=no-visible-conversation")
                    return .failed
                }
                while handoffSession != nil {
                    Log.session.info("Conversation.handoff waiting domain=\(service.domain) queued=\(handoffWaiters.count + 1)")
                    await withCheckedContinuation { self.handoffWaiters.append($0) }
                }
                guard !Task.isCancelled else {
                    if !handoffWaiters.isEmpty { handoffWaiters.removeFirst().resume() }
                    return .failed
                }
                handoffSession = session
                let attention: ConversationAttention = switch session.control {
                case .login: .loginNeeded
                case .botControl: .verificationNeeded
                case .payment: .paymentNeeded
                case nil: .inputNeeded
                }
                pauseBackgroundLease()
                interactions.announce(attention, key: "handoff.\(page.id)") { [weak self] in self?.handoffSession === session }
                defer {
                    handoffSession = nil
                    if !handoffWaiters.isEmpty { handoffWaiters.removeFirst().resume() }
                    interactions.clearAttentionNotification()
                    if !Task.isCancelled { startBackgroundExecution() }
                }
                let started = ContinuousClock.now
                defer { activeLatency?.recordHandoff(started.duration(to: .now)) }
                service.conversationHandoffs[page.id] = (id, session)
                defer { service.conversationHandoffs[page.id] = nil }
                if presentations.browser != nil {
                    return await presentations.serviceHandoff.present(session: session)
                }
                let link = ServiceInspectorLink(
                    domain: service.domain,
                    serviceName: session.title,
                    pageID: page.id,
                    isHandoff: true
                )
                embedServiceInspector(link)
                return await session.run()
            },
            rememberSecret: { [unowned self] request in
                guard let values = await presentInput(request) else { return false }
                do {
                    _ = try request.resolve(values, scope: id)
                    return true
                } catch {
                    Log.service.error("Conversation.rememberSecret failed", error: error)
                    return false
                }
            }
        )
    }

    var nativeServiceOperations: NativeServiceOperations {
        NativeServiceOperations(
            id: id,
            serviceManager: serviceManager,
            presentations: presentations,
            requireActive: { [unowned self] in
                guard isSelected else { throw RuntimeError.bridge("This device service requires the active conversation.") }
            },
            showServicePage: { [unowned self] service, page in
                embedServiceInspector(ServiceInspectorLink(
                    domain: service.domain,
                    serviceName: service.title,
                    pageID: page.id
                ))
            },
            attachTransient: { [unowned self] attachment in
                guard document.hasOpenExecution else {
                    throw RuntimeError.bridge("Browser exports require an active agent execution.")
                }
                try appendTransientAttachment(attachment)
            },
            importFile: { [unowned self] attachment, filename in
                try requireProfileMutation(Actions.fsWrite)
                let fileExtension = URL(fileURLWithPath: attachment.displayName).pathExtension
                let suggestedName = URL(fileURLWithPath: filename).pathExtension.isEmpty
                    ? "\(filename).\(fileExtension)"
                    : filename
                let file = try await importAttachment(data: attachment.data, suggestedName: suggestedName)
                embedFile(file)
                Log.session.info("Conversation.importBrowserExport filename=\(file.fileName) bytes=\(attachment.data.count)")
                return file
            },
            choose: { [unowned self] prompt in
                if let purpose = prompt.purpose {
                    return try await chooseUser(body: prompt.body, options: prompt.options, purpose: purpose)?.stringValue
                }
                let answer = await awaitPrompt(
                    prompt: prompt.body, options: prompt.options,
                    presentation: .application
                )
                return answer == Self.abortedAnswer ? nil : answer
            },
            authorizeBrowserSite: { [unowned self] site, purpose in
                try await requireApproval(action: Actions.browserSite(site), defaultPolicy: Actions.browserSiteDefaultPolicy, purpose: purpose)
            },
            userHost: userBrowseHost
        )
    }

    private func invokeIOSService(_ serviceID: String, actionID: String, args: JSONValue, purpose: String?) async throws -> JSONValue? {
        guard let service = attachedService(domain: serviceID) else {
            throw Service.InvokeError.unknown(serviceID)
        }
        return try await nativeServiceOperations.invoke(service: service, actionID: actionID, args: args, purpose: purpose)
    }

    func debugInvokeIOSService(
        _ serviceID: String,
        actionID: String,
        args: JSONValue,
        purpose: String?
    ) async throws -> JSONValue? {
        try await invokeIOSService(serviceID, actionID: actionID, args: args, purpose: purpose)
    }

    private var document = ConversationDocument() {
        didSet {
            transcriptRevision &+= 1
            let transcriptPreview = document.preview
            if self.transcriptPreview != transcriptPreview { self.transcriptPreview = transcriptPreview }
            let hasTranscript = !document.projection.isEmpty
            if self.hasTranscript != hasTranscript { self.hasTranscript = hasTranscript }
            let lastUserMessageAt = document.lastUserMessageAt
            if self.lastUserMessageAt != lastUserMessageAt { self.lastUserMessageAt = lastUserMessageAt }
            advanceBackgroundLease()
        }
    }
    private(set) var transcriptRevision: UInt64 = 0
    private(set) var transcriptPreview: String?
    private(set) var hasTranscript = false
    private(set) var lastUserMessageAt: Date?
    @ObservationIgnored var executions: [StepID: ExecutionContext] = [:]

    private struct ReferencedFilesCache {
        struct Key: Equatable {
            let references: UUID
            let files: Int
        }

        let key: Key
        let files: [FileItem]
    }

    private(set) var filesRevision = 0
    var messageFiles: [FileItem] = []
    var folderFiles: [FileItem] = []
    static let folderFilesLimit = 1_000
    @ObservationIgnored private var filesRefreshTask: Task<Void, Never>?
    @ObservationIgnored var remoteDownloads: [String: Task<FileItem?, Never>] = [:]
    @ObservationIgnored private var referencedFilesCache: ReferencedFilesCache?
    var transcript: [Block] { document.projection }
    var turns: [Turn] { document.turns }
    var transcriptBlockCount: Int { document.blockCount }
    var blockOrdinals: Range<Int> { document.firstBlockOrdinal..<document.firstBlockOrdinal + document.blockCount }
    var referencedFiles: [FileItem] {
        let key = ReferencedFilesCache.Key(references: document.fileReferencesRevision, files: filesRevision)
        if let cache = referencedFilesCache, cache.key == key { return cache.files }
        let files = document.referencedFiles
        referencedFilesCache = ReferencedFilesCache(key: key, files: files)
        return files
    }
    var blocksWithTurnID: [(block: Block, turnID: TurnID)] { document.blocksWithTurnID() }

    func filesChanged() {
        filesRevision &+= 1
        guard !isTemporary else { return }
        filesRefreshTask?.cancel()
        filesRefreshTask = Task { [weak self] in
            guard let self else { return }
            do {
                let listing = try await repository.fileListing(for: state.turns, in: scope)
                guard !Task.isCancelled, let files = listing.files else { return }
                document.refreshFiles(files)
            } catch {
                Log.session.warning("Conversation.files refresh failed id=\(id)", error: error)
            }
        }
    }

    func prependOlder(_ older: ConversationDocument) -> Bool { document.prepend(older) }

    func blocksWithTurnID(in range: Range<Int>) -> (range: Range<Int>, blocks: [(block: Block, turnID: TurnID)]) {
        document.blocksWithTurnID(in: range)
    }

    func pendingPrompt(excluding handled: Set<UUID> = []) -> ConversationPendingPrompt? {
        guard case .prompt(let prompt) = interaction,
              !handled.contains(prompt.id) else { return nil }
        return ConversationPendingPrompt(
            id: prompt.id,
            prompt: prompt.prompt,
            options: prompt.options,
            presentation: prompt.presentation
        )
    }

    private(set) var lastActivityAt: Date?

    @ObservationIgnored weak var conversationManager: ConversationManager?
    @ObservationIgnored var onPersistableChange: (() -> Void)?
    @ObservationIgnored var storedTurns: [Turn]?
    var history: ConversationHistory = .complete
    @ObservationIgnored var onPrivateDataTemporaryContinuation: ((ConversationContinuation) -> Void)?

    static let abortedAnswer = "The user stopped before answering."

    private typealias Submission = ConversationSubmissionQueue.Submission

    var queuedMessages: [QueuedMessage] { submissions.queuedMessages }

    func anchor(forSubmissionID submissionID: UUID) -> SubmissionAnchor? {
        if let blockID = document.firstBlockID(forSubmissionID: submissionID) {
            return .turn(blockID: blockID, submissionID: submissionID)
        }
        if queuedMessages.contains(where: { $0.id == submissionID }) {
            return .queued(submissionID)
        }
        return nil
    }

    private enum RunPhase: Equatable {
        case preparing
        case thinking
        case streaming
        case awaiting(Interaction)
        case finishing

        var logLabel: String {
            switch self {
            case .preparing: "preparing"
            case .thinking: "thinking"
            case .streaming: "streaming"
            case .awaiting: "awaiting"
            case .finishing: "finishing"
            }
        }
    }

    private enum SubmissionPresentation {
        case completed
        case running
        case cancelled

        var isCancelled: Bool { self == .cancelled }
    }

    private struct Run {
        let id: RunID
        let task: Task<Void, Never>
        var phase: RunPhase
        var activeSubmission: Submission?
        var completionNotification: CompletionNotification? = nil
    }

    private struct CompletionNotification {
        let title: String
        let body: String
    }

    private var activeRun: Run?
    @ObservationIgnored private var backgroundExpiredRun: RunID?
    @ObservationIgnored private lazy var submissions = ConversationSubmissionQueue(
        conversation: self,
        responseText: { [unowned self] submissionID in document.responseText(forSubmissionID: submissionID) }
    )
    @ObservationIgnored lazy var backgroundExecutions = BackgroundExecutions(conversation: self)
    var isBusy: Bool { activeRun != nil }
    var isStreamingText: Bool { activeRun?.phase == .streaming }
    var isReviewingBackgroundResult: Bool {
        if case .background = activeRun?.activeSubmission?.kind { true } else { false }
    }

    var hasSilentBackgroundTurn: Bool {
        guard case .agent(let turn, _) = document.turns.last else { return false }
        return !turn.steps.contains { step in
            switch step.kind {
            case .text(let text): !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            case .execute, .confirm, .choice: true
            case .reasoning, .contextCompaction, .wire: false
            }
        }
    }

    private func dropSilentBackgroundTurn() {
        guard hasSilentBackgroundTurn else { return }
        document.apply(.truncate(beforeTurn: document.turns.count - 1))
        Log.session.info("Conversation.backgroundFollowUp silent id=\(id)")
    }

    func admitBackgroundFollowUps() {
        guard !isBusy, !submissions.hasBackground, submissions.isEmpty,
              let job = backgroundExecutions.pendingDeliveries.first else { return }
        let submissionID = SubmissionID()
        let latency = TurnLatencyTrace(submissionID: submissionID.rawValue, conversationID: id, kind: "background")
        latency.mark(.posted)
        submissions.append(Submission(id: submissionID, kind: .background(jobID: job.id), text: "", attachments: [],
                                      skillInvocation: nil, latency: latency, state: .posted))
        Log.session.info("Conversation.backgroundFollowUp admitted id=\(id) job=\(job.id)")
        startWorker()
    }

    func waitForRun() async {
        while let run = activeRun { await run.task.value }
    }

    var turnEnding: TurnEnding? {
        guard !isBusy,
              submissions.isEmpty,
              case let .agent(turn, _) = document.turns.last else { return nil }
        return switch turn.outcome {
        case .cancelled: .stopped
        case let .failed(_, message): .failed(Self.userFacingError(message, kind: llmFailureKind(message: message)))
        case .running, .completed: nil
        }
    }
    var hasPendingInteraction: Bool { interaction != nil || handoffSession != nil }
    @ObservationIgnored private var finishingStartedAt: Date?
    @ObservationIgnored private var finishingWatchdog: Task<Void, Never>?
    @ObservationIgnored private var activeLatency: TurnLatencyTrace?
    @ObservationIgnored private var submissionPresentation = SubmissionPresentation.completed
    private let execution: any ConversationExecution
    private let feedback: any ConversationFeedback
    @ObservationIgnored private lazy var stream = ConversationAssistantStream(
        conversation: self,
        execution: execution,
        showText: { [unowned self] text in
            if isSelected { activeLatency?.mark(.firstTextVisible) }
            growAgentText(text)
        },
        replaceText: { [unowned self] text in
            if isSelected { activeLatency?.mark(.firstTextVisible) }
            document.apply(.replaceGenerationText(text))
        },
        finishTurn: { [unowned self] assistant in
            setRunPhase(assistant.stopReason == .toolUse ? .thinking : .finishing)
        }
    )

    init(id: UUID = UUID(),
         createdAt: Date = Date(),
         client: any ProviderClient,
         model: ProviderModel,
         selection: ModelSelection,
         repository: ProfileRepository,
         scope: ProfileScope,
         virtualMachine: VirtualMachine,
         presentations: AppPresentations,
         execution: any ConversationExecution,
         feedback: any ConversationFeedback,
         serviceManager: ServiceManager,
         retention: ConversationRetention = .persisted,
         parentID: UUID? = nil) {
        self.id = id
        providerSessionID = id
        self.createdAt = createdAt
        self.parentID = parentID
        self.client = client
        self.modelSelection = ModelSelection(
            region: selection.region,
            providerID: client.id,
            modelID: model.id,
            reasoningEffort: model.selectedReasoningEffort
        )
        self.repository = repository
        self.scope = scope
        self.virtualMachine = virtualMachine
        self.presentations = presentations
        self.execution = execution
        self.feedback = feedback
        self.serviceManager = serviceManager
        self.retention = retention
        self.model = model
        self.monoRepositoryHash = serviceManager.monoRepositoryHash
        remoteAgent = parentID == nil && retention == .persisted ? RemoteAgentDirectory.shared.defaultBinding : nil
        Log.session.info("Conversation created id=\(id) client=\(client.id) model=\(model.id) reasoning=\(model.selectedReasoningEffort ?? "unavailable") region=\(selection.region.rawValue) server=\(serviceManager.serverURL.absoluteString)")
    }

    func receiveAgentEvent(_ event: AgentEvent) async {
        switch event {
        case .runStarted:
            pendingContextCompactions = []
            if !document.hasOpenAgentTurn { beginAgentTurn() }
        case .generationStarted(let model, _):
            setRunPhase(.thinking)
            stream.reset()
            document.apply(.beginGeneration(model: model, at: Date()))
            for compaction in pendingContextCompactions { document.apply(.appendContextCompaction(compaction)) }
            pendingContextCompactions = []
        case .messageStart(.assistant(let assistant)):
            stream.reset()
            if !document.hasOpenAgentTurn { document.apply(.beginAgentTurn(at: assistant.timestamp)) }
            if !document.hasOpenGeneration { document.apply(.beginGeneration(model: assistant.model, at: assistant.timestamp)) }
        case .messageUpdate(_, let event):
            applyAssistantEvent(event)
        case .reasoning(let text):
            appendReasoning(text)
        case .messageEnd(.assistant(let assistant)):
            document.apply(.setGenerationAssistant(assistant))
            stream.reconcile(assistant)
            if !isTemporary, assistant.stopReason != .toolUse {
                stageCompletionNotification(assistant: assistant)
            }
            stream.end(assistant)
        case .generationFinished(let assistant, _):
            await stream.waitForDelivery()
            document.apply(.finishGeneration(Self.outcome(for: assistant, at: Date())))
            requestPersistence(.generationFinished)
        case .runFinished(let result):
            activeLatency?.mark(.agentCompleted)
            finishAgentTurnFromEvents(error: result.errorMessage)
            requestPersistence(.agentTurnFinished)
            if !submissionPresentation.isCancelled { submissionPresentation = .completed }
        case .compacted(let before, let after, let chars, let tokensBefore):
            let compaction = ContextCompaction(at: Date(), tokensBefore: tokensBefore)
            if document.lastGenerationID == nil { pendingContextCompactions.append(compaction) }
            else { document.apply(.appendContextCompaction(compaction)) }
            Log.session.info("Conversation compacted id=\(id) msgs \(before)->\(after) summaryChars=\(chars) tokensBefore=\(tokensBefore)")
        case .toolExecutionEnd(let toolCall, let result):
            document.apply(.recordToolExchange(toolCall, result))
        case .toolExecutionStart, .messageStart(_), .messageEnd(_):
            break
        }
    }

    convenience init(
        meta: ConversationMeta,
        turns: [Turn],
        context: AgentContextCheckpoint? = nil,
        restoredDocument: ConversationDocument? = nil,
        client: any ProviderClient,
        model: ProviderModel,
        selection: ModelSelection,
        repository: ProfileRepository,
        scope: ProfileScope,
        virtualMachine: VirtualMachine,
        presentations: AppPresentations,
        execution: any ConversationExecution,
        feedback: any ConversationFeedback,
        serviceManager: ServiceManager,
        retention: ConversationRetention = .persisted
    ) {
        self.init(
            id: meta.id,
            createdAt: meta.createdAt,
            client: client,
            model: model,
            selection: selection,
            repository: repository,
            scope: scope,
            virtualMachine: virtualMachine,
            presentations: presentations,
            execution: execution,
            feedback: feedback,
            serviceManager: serviceManager,
            retention: retention,
            parentID: meta.parentID
        )
        monoRepositoryHash = meta.monoRepositoryHash
        customTitle = meta.title
        isFavorite = meta.isFavorite
        document = restoredDocument ?? ConversationDocument.restoring(turns)
        let recovered = document.turns != turns
        hasUnreadResponse = meta.hasUnreadResponse
        childIDs = meta.childIDs
        remoteAgent = meta.remoteAgent
        serviceAttachments.restore(meta.attachedServiceDomains)
        lastActivityAt = meta.lastActivity
        Log.session.info("Conversation restored id=\(meta.id) turns=\(turns.count) blocks=\(transcript.count) services=\(attachedServices.count) recovered=\(recovered) context=pending")
    }

    var metadata: ConversationMeta {
        ConversationMeta(
            id: id,
            createdAt: createdAt,
            lastActivity: lastActivityAt,
            title: customTitle,
            isFavorite: isFavorite,
            model: modelSelection,
            monoRepositoryHash: monoRepositoryHash,
            attachedServiceDomains: serviceAttachments.domains,
            preview: history.partial.map(\.storedPreview) ?? transcriptPreview,
            hasUnreadResponse: hasUnreadResponse,
            parentID: parentID,
            childIDs: childIDs,
            lastUserMessageAt: lastUserMessageAt,
            remoteAgent: remoteAgent,
            turnEnding: document.turnEnding
        )
    }

    var state: ConversationState {
        ConversationState(meta: metadata, turns: document.turns, context: nil)
    }

    func exportTranscript() async throws -> Data {
        try await loadCompleteHistory()
        return try await repository.export(state)
    }

    @discardableResult
    func syncToMonoRepository() async -> [String] {
        serviceAttachments.resolve()
        let manager = serviceManager
        guard let currentHash = manager.monoRepositoryHash else { return [] }
        let currentVersions = manager.serviceSourceVersions.filter { serviceAttachments.domains.contains($0.key) }
        let previousVersions = serviceSourceVersions
        serviceSourceVersions = currentVersions
        if currentHash != monoRepositoryHash {
            monoRepositoryHash = currentHash
            onPersistableChange?()
        }
        guard let previousVersions else { return [] }
        let updated = attachedServices.filter { service in
            previousVersions[service.domain] != nil && previousVersions[service.domain] != currentVersions[service.domain]
        }
        for service in updated { _ = await service.loadManifest(reason: .attach) }
        if !updated.isEmpty {
            Log.session.info("Conversation.syncToMonoRepository id=\(id) updated=\(updated.map(\.domain).joined(separator: ",")) invalidated=false")
        }
        return updated.map(\.title)
    }

    private func markActivity(_ date: Date = Date(), persist: Bool = true) {
        lastActivityAt = date
        if persist { onPersistableChange?() }
    }

    private enum PersistenceCheckpoint: String {
        case generationFinished
        case agentTurnFinished
    }

    private func requestPersistence(_ checkpoint: PersistenceCheckpoint) {
        Log.session.debug("Conversation.persistence checkpoint id=\(id) checkpoint=\(checkpoint.rawValue) generationOpen=\(document.hasOpenGeneration) turnOpen=\(document.hasOpenAgentTurn)")
        onPersistableChange?()
    }

    private func beginAgentTurn() {
        setRunPhase(.thinking)
        switch activeRun?.activeSubmission?.kind {
        case let .system(.some(target)), let .retry(target):
            document.apply(.resumeAgentTurn(id: target))
        case .user, .browse, .system, .background, nil:
            document.apply(.beginAgentTurn(at: Date()))
        }
    }

    private func growAgentText(_ delta: String) {
        setRunPhase(.streaming)
        document.apply(.appendText(delta))
    }

    var backgroundRun: StepID? {
        Execution.currentID.flatMap { backgroundExecutions.runs[$0] == nil ? nil : $0 }
    }

    private func applyExecution(_ id: StepID, _ event: ExecutionEvent) {
        guard backgroundExecutions.runs[id] == nil else { return }
        document.apply(.execution(id, event))
    }

    func cancelInteractions(of run: StepID) {
        interactions.cancel(run: run)
    }

    var currentExecutionID: StepID? {
        if let backgroundRun { return backgroundRun }
        if let id = Execution.currentID, document.runningExecution(id) != nil { return id }
        return document.openExecutionID
    }

    @discardableResult
    func beginExecution(source: String) -> StepID {
        stream.flush()
        let id = StepID()
        executions[id] = ExecutionContext()
        document.apply(.beginExecution(source: source, id: id))
        Log.session.info("Conversation.beginExecution id=\(id.rawValue) running=\(executions.count)")
        return id
    }

    func executionAttachments(_ id: StepID) -> (files: [FileItem], transient: [TransientAttachment]) {
        let context = executions[id] ?? ExecutionContext()
        return (context.files, context.transientAttachments.sorted { $0.sequence < $1.sequence }.map(\.attachment))
    }

    func executionInvocations(_ id: StepID) -> [Invocation] {
        document.runningExecution(id)?.effects.compactMap {
            if case let .invocation(invocation) = $0 { return invocation }
            return nil
        } ?? []
    }

    func executionOmittedInvocations(_ id: StepID) -> Int {
        document.runningExecution(id)?.invocationTrace?.omittedCalls ?? 0
    }

    func executionActivatedSkills(_ id: StepID) -> [ActivatedSkillContext] {
        (executions[id]?.activatedSkills.values).map(Array.init)?.sorted {
            $0.name.localizedStandardCompare($1.name) == .orderedAscending
        } ?? []
    }

    func executionRedactions(_ id: StepID) -> Set<String> {
        executions[id]?.redactions ?? []
    }

    func activateSkill(name: String, path: String, content: String) {
        guard let id = currentExecutionID else {
            Log.session.info("Conversation.activateSkill ignored name=\(name) reason=no-execution")
            return
        }
        executions[id, default: ExecutionContext()].activatedSkills[path] = ActivatedSkillContext(
            name: name,
            path: path,
            content: content
        )
        Log.session.info("Conversation.activateSkill name=\(name) chars=\(content.count)")
    }

    func finishExecution(_ id: StepID, output: String, isError: Bool) {
        applyExecution(id, .finish(output: output, isError: isError))
        executions[id] = nil
        Log.session.info("Conversation.finishExecution id=\(id.rawValue) failed=\(isError) running=\(executions.count)")
    }

    @discardableResult
    func embedServiceControl(_ control: ServiceControl) -> PendingServiceControl {
        let execution = ensureExecutionContext()
        applyExecution(execution.id, .embed(.serviceControl(control)))
        let source = document.projection.reversed().lazy.compactMap { block -> PendingServiceControl.Source? in
            guard case .agentContent(let items) = block.kind,
                  let itemIndex = items.lastIndex(where: { item in
                      guard case .serviceControl(let embedded) = item else { return false }
                      return embedded == control
                  }) else { return nil }
            return PendingServiceControl.Source(blockID: block.id, itemIndex: itemIndex)
        }.first
        let pending = PendingServiceControl(
            id: UUID(),
            control: control,
            source: source,
            accessPreflight: attachedService(domain: control.domain)?.access.loginPreflight
        )
        if execution.standalone { finishStandaloneExecution(execution.id) }
        Log.session.info("Conversation.embedServiceControl id=\(pending.id.uuidString) domain=\(control.domain)")
        return pending
    }

    func resolveServiceControl(id controlID: UUID, result: JSONValue?) {
        interactions.resolveServiceControl(id: controlID, result: result)
    }

    func notifyPendingInteraction() {
        interactions.notifyPending()
    }

    func embedFile(_ file: FileItem) {
        let execution = ensureExecutionContext()
        appendExecutionFile(file, to: execution.id)
        applyExecution(execution.id, .embed(.artifact(file)))
        NotificationCenter.default.post(name: .fileChanged, object: file.fileURL)
        if execution.standalone { finishStandaloneExecution(execution.id) }
        Log.session.info("Conversation.embedFile filename=\(file.fileName)")
    }

    private func embedServiceInspector(_ link: ServiceInspectorLink) {
        let execution = ensureExecutionContext()
        applyExecution(execution.id, .embed(.serviceInspector(link)))
        if execution.standalone { finishStandaloneExecution(execution.id) }
        Log.session.info("Conversation.embedServiceInspector domain=\(link.domain)")
    }

    func embedSkill(_ skill: Skill) {
        let execution = ensureExecutionContext()
        applyExecution(execution.id, .embed(.skill(skill)))
        if execution.standalone { finishStandaloneExecution(execution.id) }
        Log.session.info("Conversation.embedSkill name=\(skill.name)")
    }

    func attachMedia(_ file: FileItem) {
        let execution = ensureExecutionContext()
        appendExecutionFile(file, to: execution.id)
        applyExecution(execution.id, .embed(.media(file)))
        if execution.standalone { finishStandaloneExecution(execution.id) }
        Log.session.info("Conversation.attachMedia filename=\(file.fileName)")
    }

    func renameFileReferences(from oldName: String, to newName: String, directory: URL) {
        document.renameFileReferences(from: oldName, to: newName, directory: directory)
    }

    private func appendExecutionFile(_ file: FileItem, to id: StepID) {
        guard !executions[id, default: ExecutionContext()].files.contains(where: {
            $0.fileName.caseInsensitiveCompare(file.fileName) == .orderedSame
        }) else { return }
        executions[id, default: ExecutionContext()].files.append(file)
    }

    @discardableResult
    func ensureExecutionContext() -> (id: StepID, standalone: Bool) {
        if let id = currentExecutionID { return (id, false) }
        Log.session.info("Conversation.ensureExecutionContext effect outside execution; opening a standalone turn")
        if !document.hasOpenAgentTurn {
            if case let .agent(_, id) = document.turns.last {
                document.apply(.resumeAgentTurn(id: id))
            } else {
                document.apply(.beginAgentTurn(at: Date()))
            }
        }
        if !document.hasOpenGeneration {
            document.apply(.beginGeneration(model: model.id, at: Date()))
        }
        return (beginExecution(source: ""), true)
    }

    private func finishStandaloneExecution(_ id: StepID, output: String = "", isError: Bool = false) {
        finishExecution(id, output: output, isError: isError)
        guard !isBusy else { return }
        closeOpenTurn(isError ? .failed(at: Date(), message: output) : .completed(at: Date()))
    }

    private func settleIdleTurn() {
        guard !isBusy, document.hasOpenAgentTurn else { return }
        if let id = document.openExecutionID { finishExecution(id, output: "", isError: false) }
        closeOpenTurn(.completed(at: Date()))
        Log.session.info("Conversation.idleTurn settled id=\(id)")
    }

    private func closeOpenTurn(_ outcome: TurnOutcome) {
        if document.hasOpenGeneration { document.apply(.finishGeneration(outcome)) }
        if document.hasOpenAgentTurn { document.apply(.finishAgentTurn(outcome)) }
        requestPersistence(.agentTurnFinished)
    }

    func clearNotice() {
        notice = .none
    }

    func appendReportedProgress(_ message: String) throws {
        guard let id = currentExecutionID else {
            throw RuntimeError.bridge("ox.user.progress: no JavaScript execution is active")
        }
        applyExecution(id, .embed(.progress(message)))
    }

    @discardableResult
    func awaitPrompt(
        prompt: String,
        options: [String],
        kind: ConversationPromptKind = .choice,
        allowsCustomAnswer: Bool = false,
        presentation: ConversationPromptPresentation = .conversation,
        form: UserInputRequest? = nil
    ) async -> String {
        await interactions.awaitPrompt(
            prompt: prompt,
            options: options,
            kind: kind,
            allowsCustomAnswer: allowsCustomAnswer,
            presentation: presentation,
            form: form
        )
    }

    func resolvePrompt(blockId: UUID, answer: String) {
        interactions.resolvePrompt(blockId: blockId, answer: answer)
    }

    @discardableResult
    func appendInvocation(name: String, purpose: String, args: JSONValue) -> UUID {
        let execution = ensureExecutionContext().id
        let invocation = Invocation(name: name, purpose: purpose, args: args)
        if Invocation.parentID == nil {
            if backgroundExecutions.runs[execution] == nil {
                applyExecution(execution, .recordInvocation(invocation))
            } else {
                backgroundExecutions.record(invocation, in: execution)
            }
        }
        activeLatency?.recordCallStarted(id: invocation.id.uuidString, name: name, kind: .function)
        Log.session.info("Conversation.invocation appended id=\(invocation.id) name=\(name) parent=\(Invocation.parentID?.uuidString ?? "none")")
        return invocation.id
    }

    func appendReasoning(_ text: String) {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        document.apply(.appendReasoning(trimmed))
    }

    private func applyAssistantEvent(_ event: AssistantEvent) {
        advanceBackgroundLease()
        switch event {
        case .textDelta(let index, let delta, _):
            guard !delta.isEmpty else { return }
            stream.appendDelta(delta, block: index)
        case .toolCallDelta:
            stream.flush()
            setRunPhase(.thinking)
        case .start(let partial):
            stream.reconcile(partial)
        case .thinkingDelta, .textEnd, .thinkingEnd, .toolCallEnd, .done, .failed:
            break
        }
    }

    func resolveInvocation(invocationID: UUID, outcome: Invocation.Outcome) {
        let failed: Bool = if case .failed = outcome { true } else { false }
        let resultBytes: Int? = if case .succeeded(let value) = outcome {
            try? JSONEncoder().encode(value ?? .null).count
        } else { nil }
        activeLatency?.recordCallCompleted(id: invocationID.uuidString, failed: failed, resultBytes: resultBytes)
        if let parent = Invocation.parentID {
            Log.session.info("Conversation.invocation resolved id=\(invocationID) parent=\(parent) failed=\(failed) resultBytes=\(resultBytes ?? 0)")
        } else if !backgroundExecutions.resolve(invocationID, outcome: redactedOutcome(outcome)) {
            document.apply(.resolveInvocation(id: invocationID, outcome: redactedOutcome(outcome)))
        }
    }

    func redactInExecution(_ values: some Sequence<String>) {
        guard let execution = currentExecutionID else {
            Log.session.info("Conversation.redactInExecution ignored id=\(id) reason=no-execution")
            return
        }
        let added = Set(values.filter { $0.count >= 4 }).subtracting(executionRedactions(execution))
        guard !added.isEmpty else { return }
        executions[execution, default: ExecutionContext()].redactions.formUnion(added)
        applyExecution(execution, .redact(added))
        Log.session.info("Conversation.redactInExecution id=\(id) values=\(executionRedactions(execution).count)")
    }

    private func redactedOutcome(_ outcome: Invocation.Outcome) -> Invocation.Outcome {
        let redactions = currentExecutionID.map(executionRedactions) ?? []
        guard !redactions.isEmpty else { return outcome }
        return switch outcome {
        case .succeeded(let value): .succeeded(value.map { SecretAttempt.redact($0, values: redactions) })
        case .failed(let message): .failed(SecretAttempt.redact(message, values: redactions))
        case .running: .running
        }
    }

    func tracked<T>(_ action: String, _ args: JSONValue, purpose: String, groupsCalls: Bool = false, _ body: () async throws -> T) async throws -> T {
        let execution = ensureExecutionContext()
        return try await Execution.$currentID.withValue(execution.id) {
            let invocationID = appendInvocation(name: action, purpose: purpose, args: args)
            do {
                try await requireApproval(
                    action: action,
                    args: args.toAny(),
                    purpose: purpose
                )
                let value = try await Invocation.$parentID.withValue(groupsCalls ? invocationID : Invocation.parentID) {
                    try await body()
                }
                resolveInvocation(invocationID: invocationID, outcome: .succeeded(Self.outcomeValue(value)))
                if execution.standalone { finishStandaloneExecution(execution.id) }
                return value
            } catch {
                resolveInvocation(invocationID: invocationID, outcome: .failed(error.localizedDescription))
                if execution.standalone { finishStandaloneExecution(execution.id, output: error.localizedDescription, isError: true) }
                throw error
            }
        }
    }

    private static func outcomeValue(_ value: Any?) -> JSONValue? {
        if let value = value as? JSONValue { return value == .null ? nil : value }
        guard let value, !(value is NSNull) else { return nil }
        return .from(value)
    }

    func requireApproval(
        action: String,
        defaultPolicy: ActionPolicy? = nil,
        args: Any? = nil,
        purpose: String? = nil,
        prompt: String? = nil
    ) async throws {
        try await requireWritableFileAction(action, args: args)
        try await interactions.requireApproval(action: action, defaultPolicy: defaultPolicy, args: args, purpose: purpose, prompt: prompt)
    }

    func editAndRerun(at blockId: UUID, newText: String) async -> (receipt: SubmissionReceipt, replacement: Conversation)? {
        guard (try? await loadCompleteHistory()) != nil,
              let target = document.turnIndex(containingBlock: blockId),
              let cut = document.lastUserTurn(through: target) else {
            Log.session.warning("Conversation.rerun no cut for block=\(blockId)")
            return nil
        }
        Log.session.info("Conversation.rerun id=\(id) at=\(blockId) cutEntry=\(cut.index)")
        cancelAll()
        let snapshot = continuation(
            before: cut.index,
            intent: cut.turn.intent,
            attachments: cut.turn.attachments,
            skillInvocation: cut.turn.skillInvocation
        )
        guard let replacement = conversationManager?.replaceForRerun(from: self, snapshot: snapshot) else { return nil }
        let receipt = replacement.enqueue(newText, attachments: cut.turn.attachments)
        replacement.openingSubmission = receipt
        return (receipt, replacement)
    }

    var hasOpeningSubmission: Bool { openingSubmission != nil }

    func takeOpeningSubmission() -> SubmissionReceipt? {
        defer { openingSubmission = nil }
        return openingSubmission
    }

    func branchSnapshot(at blockId: UUID) async -> ConversationContinuation? {
        guard let target = document.turnIndex(containingBlock: blockId) else { return nil }
        var binding: RemoteAgentBinding?
        if remoteAgent != nil {
            do { binding = try await forkRemote(through: Array(document.turns[...target])) } catch {
                Log.session.error("Conversation.remote fork failed id=\(id)", error: error)
                notice = .outsideTurn(String(localized: "Couldn't branch: \(error.localizedDescription)"))
                return nil
            }
        }
        return continuation(
            before: target + 1,
            intent: "",
            attachments: [],
            skillInvocation: nil,
            remoteAgent: binding
        )
    }

    func latestContinuation() -> ConversationContinuation? {
        if let activeSubmission = activeRun?.activeSubmission, case .user = activeSubmission.kind {
            if let index = document.lastUserTurnIndex(forSubmissionID: activeSubmission.id) {
                return continuation(
                    before: index,
                    intent: activeSubmission.text,
                    attachments: activeSubmission.attachments,
                    skillInvocation: activeSubmission.skillInvocation
                )
            }
            let index = document.runningAgentTurnIndex ?? document.turns.endIndex
            Log.session.warning("Conversation.continuation activeFallback id=\(id) submission=\(activeSubmission.id.rawValue) turns=\(index)")
            return continuation(
                before: index,
                intent: activeSubmission.text,
                attachments: activeSubmission.attachments,
                skillInvocation: activeSubmission.skillInvocation
            )
        }
        guard let last = document.lastUserTurn(through: document.turns.count - 1) else { return nil }
        return continuation(
            before: last.index,
            intent: last.turn.intent,
            attachments: last.turn.attachments,
            skillInvocation: last.turn.skillInvocation
        )
    }

    private func continuation(
        before index: Int,
        intent: String,
        attachments: [FileItem],
        skillInvocation: UserSkillInvocation?,
        remoteAgent: RemoteAgentBinding? = nil
    ) -> ConversationContinuation {
        let branchedMeta = ConversationMeta(
            id: UUID(),
            createdAt: Date(),
            lastActivity: Date(),
            title: nil,
            isFavorite: false,
            model: modelSelection,
            monoRepositoryHash: monoRepositoryHash,
            attachedServiceDomains: serviceAttachments.domains,
            preview: nil,
            remoteAgent: remoteAgent
        )
        return ConversationContinuation(
            meta: branchedMeta,
            turns: Array(document.turns[..<index]),
            intent: intent,
            attachments: attachments,
            skillInvocation: skillInvocation
        )
    }

    func retryFailedTurn() -> SubmissionReceipt? {
        guard !isBusy, case .failed = turnEnding,
              case let .agent(turn, target) = document.turns.last else { return nil }
        let stoppedAtLength = turn.generations.last?.assistantMessage.map { $0.stopReason == .length && $0.content.toolCalls.isEmpty } ?? false
        let producedOutput = !turn.steps.isEmpty || turn.generations.contains { !($0.assistantMessage?.content.isEmpty ?? true) }
        if remoteAgent != nil, !producedOutput, case let .user(request, _)? = document.turns.last(where: { if case .user = $0 { true } else { false } }) {
            Log.session.info("Conversation.retryFailed resend id=\(id) turn=\(target.rawValue)")
            return enqueue(request.intent, attachments: request.attachments, skillInvocation: request.skillInvocation,
                           kind: .retry(resume: target), submissionID: SubmissionID())
        }
        if remoteAgent != nil || stoppedAtLength {
            Log.session.info("Conversation.retryFailed continue id=\(id) remote=\(remoteAgent != nil)")
            return enqueue(L10n.string("Continue", comment: "Message sent when the user resumes a stopped conversation reply."))
        }
        Log.session.info("Conversation.retryFailed id=\(id) turn=\(target.rawValue)")
        return enqueue("", attachments: [], skillInvocation: nil, kind: .retry(resume: target), submissionID: SubmissionID())
    }

    @discardableResult
    func enqueue(
        _ intent: String,
        attachments: [FileItem] = [],
        skillInvocation: UserSkillInvocation? = nil
    ) -> SubmissionReceipt {
        enqueue(
            intent,
            attachments: attachments,
            skillInvocation: skillInvocation,
            submissionID: SubmissionID()
        )
    }

    func submitAndWait(
        _ intent: String,
        attachments: [FileItem] = [],
        skillInvocation: UserSkillInvocation? = nil
    ) async -> ConversationSubmissionOutcome {
        let submissionID = SubmissionID()
        return await withTaskCancellationHandler {
            await withCheckedContinuation { continuation in
                guard !Task.isCancelled else {
                    continuation.resume(returning: .cancelled)
                    return
                }
                submissions.wait(for: submissionID, continuation)
                enqueue(
                    intent,
                    attachments: attachments,
                    skillInvocation: skillInvocation,
                    submissionID: submissionID
                )
            }
        } onCancel: {
            Task { @MainActor [weak self] in
                self?.submissions.detach(submissionID)
            }
        }
    }

    func submitUntilAttention(
        _ intent: String,
        skillInvocation: UserSkillInvocation? = nil
    ) async -> ConversationSubmissionOutcome {
        await withTaskGroup(of: ConversationSubmissionOutcome.self) { group in
            group.addTask { @MainActor in
                await self.submitAndWait(intent, skillInvocation: skillInvocation)
            }
            group.addTask { @MainActor in
                while !Task.isCancelled {
                    if self.hasPendingInteraction { return .needsAttention }
                    try? await Task.sleep(for: .milliseconds(50))
                }
                return .cancelled
            }
            let outcome = await group.next() ?? .cancelled
            group.cancelAll()
            if outcome == .needsAttention {
                Log.session.info("Conversation.submitUntilAttention paused id=\(id) reason=pendingInteraction")
            }
            return outcome
        }
    }

    @discardableResult
    func send(
        _ intent: String,
        attachments: [FileItem] = [],
        skillInvocation: UserSkillInvocation? = nil
    ) -> SubmissionReceipt {
        guard skillInvocation == nil, let run = activeRun, run.phase != .preparing,
              let session = remoteSession, session.acceptsSteer else {
            return enqueue(intent, attachments: attachments, skillInvocation: skillInvocation)
        }
        let submissionID = SubmissionID()
        publishFollowIntents([])
        notice = .none
        submissions.append(Submission(
            id: submissionID,
            kind: .user,
            text: intent,
            attachments: attachments,
            skillInvocation: nil,
            latency: TurnLatencyTrace(submissionID: submissionID.rawValue, conversationID: id, kind: "steer"),
            state: .steering(.sending)
        ))
        Log.session.info("Conversation.steer id=\(id) submission=\(submissionID.rawValue) run=\(run.id.rawValue.uuidString.prefix(8)) phase=\(run.phase.logLabel) attachments=\(attachments.count)")
        Task { await steerRemote(ConversationInput(text: intent, attachments: attachments), submissionID: submissionID, session: session) }
        return SubmissionReceipt(id: submissionID.rawValue, disposition: .steering)
    }

    var hasPendingSteer: Bool { submissions.isSteering }

    func isSendingSteer(_ submissionID: SubmissionID) -> Bool { submissions.state(of: submissionID) == .steering(.sending) }

    func acceptSteer(_ submissionID: SubmissionID) {
        submissions.advanceSteer(submissionID, from: .sending, to: .pending)
    }

    func withdrawQueued(stopping: Bool = false) async -> QueuedMessage.Withdrawal {
        let order = submissions.submissions.map(\.id)
        let steers = submissions.submissions.filter { $0.isEditable && $0.state == .steering(.pending) }.map(\.id)
        for id in steers { submissions.advanceSteer(id, from: .pending, to: .withdrawing) }
        var taken = takeWithdrawn { $0.state == .queued && $0.needsPosting }
        let session = remoteSession
        if stopping { stopCurrentTurn() }
        var withdrawn: Set<SubmissionID>? = []
        if !steers.isEmpty, let session, let conversationID = session.conversationID {
            withdrawn = await unsteerRemote(steers, client: session.client, conversationID: conversationID)
        }
        let ended = session == nil || remoteSession !== session || session?.acceptsSteer != true
        taken += takeWithdrawn { $0.state == .steering(.withdrawing) && (ended || withdrawn?.contains($0.id) == true) }
        taken += takeWithdrawn { $0.state == .queued && $0.needsPosting }
        for id in steers { submissions.advanceSteer(id, from: .withdrawing, to: .pending) }
        taken.sort { (order.firstIndex(of: $0.id) ?? .max) < (order.firstIndex(of: $1.id) ?? .max) }
        Log.session.info("Conversation.withdraw id=\(id) stopping=\(stopping) taken=\(taken.count) steers=\(steers.count) withdrawn=\(withdrawn?.count ?? -1) ended=\(ended) queueDepth=\(submissions.count)")
        guard taken.isEmpty else {
            return .withdrawn(text: taken.map(\.text).joined(separator: "\n\n"), attachments: taken.flatMap(\.attachments))
        }
        return withdrawn == nil || steers.isEmpty ? .unavailable : .delivered
    }

    private func takeWithdrawn(where matches: (Submission) -> Bool) -> [Submission] {
        let taken = submissions.submissions.filter { $0.isEditable && matches($0) }.compactMap { submissions.take($0.id) }
        for submission in taken {
            if activeRun?.activeSubmission?.id == submission.id { activeRun?.task.cancel() }
            submission.latency.finish(outcome: "withdrawn", client: client.id, model: model.id)
        }
        return taken
    }

    func returnSteer(_ submissionID: SubmissionID, reason: String) {
        guard submissions.unsteer(submissionID) else { return }
        Log.session.info("Conversation.steer returned id=\(id) submission=\(submissionID.rawValue) reason=\(reason)")
        if !isBusy { startWorker() }
    }

    func returnSteers(reason: String) {
        let count = submissions.unsteerAll()
        guard count > 0 else { return }
        Log.session.info("Conversation.steer returned id=\(id) count=\(count) reason=\(reason)")
    }

    func deliverSteer() async {
        guard let submission = submissions.takeSteering() else {
            Log.session.warning("Conversation.steer unmatched id=\(id)")
            return
        }
        let at = Date()
        if document.hasOpenGeneration {
            Log.session.warning("Conversation.steer closedOpenGeneration id=\(id) submission=\(submission.id.rawValue)")
            document.apply(.finishGeneration(.completed(at: at)))
        }
        if document.hasOpenAgentTurn { document.apply(.finishAgentTurn(.completed(at: at))) }
        await recordRemoteTurns(.reply)
        document.apply(.appendUser(intent: submission.text, attachments: submission.attachments, at: at, submissionID: submission.id))
        submission.latency.mark(.posted)
        markActivity(at)
        await recordRemoteTurns(.request)
        document.apply(.beginAgentTurn(at: at))
        submission.latency.mark(.consumed)
        submission.latency.finish(outcome: "steered", client: client.id, model: model.id)
        Log.session.info("Conversation.steer delivered id=\(id) submission=\(submission.id.rawValue) pending=\(submissions.isSteering)")
    }

    @discardableResult
    func enqueuePage(_ url: URL) -> SubmissionReceipt {
        enqueue(url.absoluteString, attachments: [], skillInvocation: nil, kind: .browse(url), submissionID: SubmissionID())
    }

    @discardableResult
    private func enqueue(
        _ intent: String,
        attachments: [FileItem],
        skillInvocation: UserSkillInvocation?,
        kind: Submission.Kind = .user,
        submissionID: SubmissionID
    ) -> SubmissionReceipt {
        publishFollowIntents([])
        settleIdleTurn()
        if document.turns.isEmpty, submissions.isEmpty, parentID == nil {
            feedback.startedConversation(firstSubmissionID: submissionID.rawValue)
        }
        let posting = !isBusy
        notice = .none
        let continuing = if case .retry = kind { true } else { false }
        let latency = TurnLatencyTrace(submissionID: submissionID.rawValue, conversationID: id, kind: continuing ? "retry" : "user")
        if posting && !continuing {
            let at = Date()
            document.apply(.appendUser(
                intent: intent,
                attachments: attachments,
                skillInvocation: skillInvocation,
                at: at,
                submissionID: submissionID
            ))
            markActivity(at)
            latency.mark(.posted)
        }
        submissions.append(Submission(
            id: submissionID,
            kind: kind,
            text: intent,
            attachments: attachments,
            skillInvocation: skillInvocation,
            latency: latency,
            state: posting ? .posted : .queued
        ))
        if !isBusy { startWorker() }
        let receipt = SubmissionReceipt(id: submissionID.rawValue, disposition: posting ? .posted : .queued)
        Log.session.info("Conversation.enqueue id=\(id) submission=\(submissionID.rawValue) disposition=\(receipt.disposition.rawValue) queueDepth=\(submissions.count) attachments=\(attachments.count)")
        return receipt
    }

    private func enqueueSystemEvent(_ event: JSONValue, source: ConversationServiceAttachments.SystemEvent) {
        let note: String
        do {
            note = try ModelPromptRenderer.shared.render(.runtimeEvent, input: event)
        } catch {
            Log.session.error("Conversation.enqueueSystemEvent rendering failed id=\(id) source=\(source.logLabel)", error: error)
            return
        }
        Log.session.info("Conversation.enqueueSystemEvent id=\(id) source=\(source.logLabel) queueDepth=\(submissions.count)")
        notice = .none
        let submissionID = SubmissionID()
        let latency = TurnLatencyTrace(submissionID: submissionID.rawValue, conversationID: id, kind: source.logLabel)
        latency.mark(.posted)
        submissions.append(Submission(
            id: submissionID,
            kind: .system(resume: document.lastAgentTurnID),
            text: note,
            attachments: [],
            skillInvocation: nil,
            latency: latency,
            state: .posted
        ))
        if !isBusy { startWorker() }
    }

    func loginService(
        domain: String,
        resumeAgent: Bool = true
    ) async -> JSONValue? {
        await serviceAttachments.login(domain: domain, resumeAgent: resumeAgent)
    }

    func cancelQueued(_ blockId: UUID) {
        guard let submission = submissions.queued(blockId) else { return }
        Log.session.info("Conversation.cancelQueued id=\(id) block=\(blockId) queueDepth=\(submissions.count)")
        submissions.remove(submission.id)
        if activeRun?.activeSubmission?.id == submission.id {
            activeRun?.task.cancel()
        }
        submission.latency.finish(outcome: "cancelledQueued", client: client.id, model: model.id)
    }

    func cancelAll() {
        cancelModelSelectionChange()
        for submission in submissions.drain() {
            submission.latency.finish(outcome: "cancelledQueued", client: client.id, model: model.id)
        }
        submissions.cancelWaiters()
        notice = .none
        submissionPresentation = .cancelled
        interactions.cancelAll()
        let runID = activeRun?.id
        activeRun?.task.cancel()
        Log.session.info("Conversation.cancelAll id=\(id) run=\(runID.map { String($0.rawValue.uuidString.prefix(8)) } ?? "idle")")
        stream.cancel()
    }

    func stopCurrentTurn() {
        conversationManager?.stopChildren(of: self)
        guard isBusy else {
            Log.session.info("Conversation.stopCurrentTurn ignored id=\(id) reason=idle")
            return
        }
        Log.session.info("Conversation.stopCurrentTurn id=\(id) queueDepth=\(submissions.count)")
        cancelModelSelectionChange()
        notice = .none
        submissionPresentation = .cancelled
        activeRun?.task.cancel()
        interactions.cancelAll()
        stream.cancel()
        if activeRun?.phase != .preparing { setRunPhase(.thinking) }
    }

    private func stageCompletionNotification(assistant: AssistantMessage) {
        let text = assistant.content.compactMap {
            if case .text(let t) = $0 { return t.text }; return nil
        }.joined()
        let preview = MarkdownBlock.plainText(text).trimmingCharacters(in: .whitespacesAndNewlines)
        let body = preview.isEmpty ? L10n.string("Your conversation finished while you were away.", comment: "Notification body shown when a conversation turn completes while the app is backgrounded and there is no preview text.") : String(preview.prefix(140))
        activeRun?.completionNotification = CompletionNotification(title: title, body: body)
    }

    private func finishAgentTurnFromEvents(error: String?) {
        let at = Date()
        let outcome: TurnOutcome
        if submissionPresentation.isCancelled || activeRun?.task.isCancelled == true || error == "aborted" {
            outcome = .cancelled(at: at)
        } else if let error {
            outcome = .failed(at: at, message: error)
        } else {
            outcome = .completed(at: at)
        }
        if document.hasOpenGeneration { document.apply(.finishGeneration(outcome)) }
        if document.hasOpenAgentTurn { document.apply(.finishAgentTurn(outcome)) }
    }

    func presentDurableToolAssistant(_ assistant: AssistantMessage) {
        if !document.hasOpenAgentTurn {
            if case .agent(_, let id) = document.turns.last { document.apply(.resumeAgentTurn(id: id)) }
            else { document.apply(.beginAgentTurn(at: assistant.timestamp)) }
        }
        if !document.hasOpenGeneration {
            if case .agent(let turn, _) = document.turns.last, let generation = turn.generations.last,
               generation.assistantMessage == assistant {
                document.apply(.resumeGeneration(id: generation.id))
            } else { document.apply(.beginGeneration(model: assistant.model, at: assistant.timestamp)) }
        }
        document.apply(.setGenerationAssistant(assistant))
        document.apply(.replaceGenerationText(stream.present(assistant)))
    }

    func replaceTurns(from index: Int, with replacement: [Turn]) {
        stream.cancel()
        document.apply(.replaceTurns(from: index, with: replacement))
        requestPersistence(.agentTurnFinished)
    }

    func prepareDurableRecovery() async throws {
        try await durablePreparation?.value
        if activeRun?.phase != .preparing { await waitForRun() }
        try await freezeMemorySnapshot()
        await Skills.shared.waitUntilCurrent()
        _ = try await prepareDurableConversation(configuration: agentConfiguration(client: client, model: model))
    }

    func resumeDurableSubmission(_ submissionID: Int, requestID: String?) {
        resumeRun("submission=\(submissionID)") { try await self.resumeSubmission(submissionID, requestID: requestID) }
    }

    func resumeRun(_ label: String, _ work: @escaping @MainActor () async throws -> ConversationRunResult) {
        guard !isBusy else { return }
        let runID = RunID()
        submissionPresentation = .running
        if case .agent(_, let id) = document.turns.last { document.apply(.resumeAgentTurn(id: id)) }
        else { document.apply(.beginAgentTurn(at: Date())) }
        let task = Task { @MainActor [weak self] in
            guard let self else { return }
            defer { finishWorker(runID) }
            do {
                let result = try await work()
                if let error = result.errorMessage, error != "aborted" { notice = .turnFailed(Self.userFacingError(error, kind: result.failureKind)) }
                document.apply(.sealAllTurns)
                markActivity(Date())
                onPersistableChange?()
            } catch {
                submissionPresentation = .completed
                notice = .outsideTurn(error.localizedDescription)
                Log.session.error("Conversation.recovery failed conversation=\(id) \(label)", error: error)
            }
        }
        activeRun = Run(id: runID, task: task, phase: .thinking, activeSubmission: nil)
        startBackgroundExecution()
    }

    private func startWorker() {
        guard !isBusy, execution.foregroundExecutionAvailable || execution.backgroundLease.isHeld,
              let submission = submissions.next else { return }
        let runID = RunID()
        let queueDepth = submissions.count
        let task = Task { @MainActor [weak self] in
            guard let self else { return }
            defer { finishWorker(runID) }
            await waitUntilProfilePrepared(runID: runID)
            await resolveRuntimeModel(runID: runID)
            if Task.isCancelled {
                submissions.remove(submission.id)
                submission.latency.finish(outcome: "cancelled", client: client.id, model: model.id)
                return
            }
            guard var submission = submissions.take(submission.id) else { return }
            setRunPhase(.thinking)
            if submission.needsPosting {
                let at = Date()
                document.apply(.appendUser(
                    intent: submission.text,
                    attachments: submission.attachments,
                    skillInvocation: submission.skillInvocation,
                    at: at,
                    submissionID: submission.id
                ))
                submission.post()
                submission.latency.mark(.posted)
                Log.session.info("Conversation.submission posted id=\(id) submission=\(submission.id.rawValue)")
                markActivity(at)
            }
            submission.consume()
            submission.latency.mark(.consumed)
            Log.session.info("Conversation.worker consume id=\(id) submission=\(submission.id.rawValue)")
            activeLatency = submission.latency
            await runOne(submission, runID: runID)
            activeLatency = nil
        }
        activeRun = Run(id: runID, task: task, phase: .preparing, activeSubmission: submission)
        startBackgroundExecution()
        Log.session.info("Conversation.worker start id=\(id) run=\(runID.rawValue.uuidString.prefix(8)) queueDepth=\(queueDepth)")
    }

    private func waitUntilProfilePrepared(runID: RunID) async {
        guard let conversationManager else { return }
        let startedAt = Date()
        await conversationManager.profilePreparation()
        let waitedMs = Int(Date().timeIntervalSince(startedAt) * 1_000)
        Log.session.info("Conversation.worker profileReady id=\(id) run=\(runID.rawValue.uuidString.prefix(8)) waitedMs=\(waitedMs)")
    }

    private func resolveRuntimeModel(runID: RunID) async {
        let registry = ProviderRegistry.shared
        guard registry.canDiscoverModels(id: client.id),
              client.models.isEmpty || registry.client(id: client.id)?.models.contains(where: { $0.id == model.id }) != true else { return }
        await registry.refreshModelsIfStale(id: client.id)
        guard let current = registry.client(id: client.id), !current.models.isEmpty else {
            Log.session.warning("Conversation.worker runtimeModelsUnavailable id=\(id) run=\(runID.rawValue.uuidString.prefix(8)) client=\(client.id) model=\(model.id)")
            return
        }
        let resolved = registry.model(for: modelSelection, client: current)
        Log.session.info("Conversation.worker runtimeModel id=\(id) run=\(runID.rawValue.uuidString.prefix(8)) client=\(current.id) model=\(model.id) -> \(resolved.id)")
        switchModel(to: current, model: resolved, selection: modelSelection)
    }

    private func finishWorker(_ runID: RunID) {
        guard let run = activeRun, run.id == runID else { return }
        defer { execution.backgroundLease.leave(runID: runID) }
        defer { if !submissions.isEmpty { startWorker() } else { backgroundExecutions.refresh() } }
        let conversationFailed = notice.errorMessage != nil
        let conversationStopped = submissionPresentation.isCancelled || run.task.isCancelled
        let conversationSucceeded = !conversationStopped && !conversationFailed
        let hasUnreadResult = conversationSucceeded || conversationFailed
        settleModelSelectionChange(runID: runID, succeeded: conversationSucceeded && !run.task.isCancelled)
        let completionNotification = conversationSucceeded ? run.completionNotification : nil
        interactions.clearAttentionNotification()
        finishFinishingDiagnostics(next: "idle")
        activeRun = nil
        if hasUnreadResult, !isTranscriptVisible {
            hasUnreadResponse = true
            Log.session.info("Conversation.unread id=\(id)")
            onPersistableChange?()
        }
        Log.session.info("Conversation.worker finish id=\(id) run=\(runID.rawValue.uuidString.prefix(8)) conversationFailed=\(conversationFailed) conversationSucceeded=\(conversationSucceeded) conversationStopped=\(conversationStopped)")
        guard let completionNotification else { return }
        feedback.notifyCompletion(id: id, title: completionNotification.title, body: completionNotification.body)
    }

    private func setRunPhase(_ phase: RunPhase) {
        guard interaction == nil else {
            Log.session.warning("Conversation.phase ignored id=\(id) phase=\(phase.logLabel) reason=awaitingInteraction")
            return
        }
        replaceRunPhase(phase)
    }

    private func replaceRunPhase(_ phase: RunPhase) {
        guard activeRun?.phase != phase else { return }
        Log.session.debug("Conversation.phase id=\(id) from=\(activeRun?.phase.logLabel ?? "idle") to=\(phase.logLabel)")
        if activeRun?.phase == .finishing {
            finishFinishingDiagnostics(next: phase.logLabel)
        }
        guard activeRun != nil else { return }
        activeRun?.phase = phase
        if phase == .finishing { beginFinishingDiagnostics() }
    }

    private func beginFinishingDiagnostics() {
        let startedAt = Date()
        finishingStartedAt = startedAt
        finishingWatchdog?.cancel()
        Log.session.debug("Conversation.finishing begin id=\(id)")
        finishingWatchdog = Task { @MainActor [weak self] in
            do {
                try await Task.sleep(for: .seconds(1))
            } catch {
                return
            }
            guard let self,
                  self.activeRun?.phase == .finishing,
                  self.finishingStartedAt == startedAt else { return }
            let durationMs = Int(Date().timeIntervalSince(startedAt) * 1_000)
            Log.session.warning("Conversation.finishing slow id=\(self.id) durationMs=\(durationMs)")
        }
    }

    private func finishFinishingDiagnostics(next: String) {
        guard let startedAt = finishingStartedAt else { return }
        finishingStartedAt = nil
        finishingWatchdog?.cancel()
        finishingWatchdog = nil
        let durationMs = Int(Date().timeIntervalSince(startedAt) * 1_000)
        Log.session.debug("Conversation.finishing end id=\(id) next=\(next) durationMs=\(durationMs)")
    }

    private func startBackgroundExecution() {
        guard !hasPendingInteraction,
              let runID = activeRun?.id else { return }
        execution.backgroundLease.join(runID: runID, conversationID: id, title: { [weak self] in self?.title ?? "" }) { [weak self] in
            self?.survivesBackgroundExpiry(runID: runID) ?? true
        }
    }

    private func advanceBackgroundLease() {
        guard let runID = activeRun?.id else { return }
        execution.backgroundLease.advance(runID: runID)
    }

    private func pauseBackgroundLease() {
        guard let runID = activeRun?.id else { return }
        execution.backgroundLease.pause(runID: runID)
    }

    private func survivesBackgroundExpiry(runID: RunID) -> Bool {
        guard activeRun?.id == runID else { return true }
        guard case .local = agentRoute else {
            Log.session.info("Conversation.backgroundLeaseExpired id=\(id) run=\(runID.rawValue) agent=remote action=continue")
            return true
        }
        Log.session.warning("Conversation.backgroundLeaseExpired id=\(id) run=\(runID.rawValue)")
        backgroundExpiredRun = runID
        stream.flush()
        stopCurrentTurn()
        return false
    }

    private func runOne(_ submission: Submission, runID: RunID) async {
        submissionPresentation = .running
        submission.latency.mark(.runStarted)
        Log.session.info("Conversation.runOne start id=\(id) client=\(client.id) model=\(model.id)")
        if activeRun?.id == runID { activeRun?.activeSubmission = submission }
        var submissionResult: ConversationRunResult?
        defer {
            settleModelSelectionChange(runID: runID,
                succeeded: submissionResult?.outcome == .completed && !Task.isCancelled)
            if activeRun?.id == runID { activeRun?.activeSubmission = nil }
        }
        if case .browse(let url) = submission.kind {
            let failure = await runPage(url)
            submission.latency.finish(outcome: failure == nil ? "completed" : "error", client: client.id, model: model.id)
            submissions.resolve(submission, error: failure, failureKind: nil, cancelled: Task.isCancelled)
            return
        }
        do {
            try Task.checkCancellation()
            try await freezeMemorySnapshot()
        } catch {
            let cancelled = error is CancellationError || submissionPresentation.isCancelled
            submissionPresentation = cancelled ? .cancelled : .completed
            let message = cancelled ? "aborted" : error.localizedDescription
            Log.session.error("Conversation Profile documents unavailable id=\(id) error=\(message)")
            if !cancelled { notice = .outsideTurn(message) }
            submission.latency.finish(outcome: cancelled ? "cancelled" : "rejected", client: client.id, model: model.id)
            submissions.resolve(submission, error: message, failureKind: nil, cancelled: cancelled)
            return
        }
        await Skills.shared.waitUntilCurrent()
        skillSession.snapshots = [:]
        if let invocation = submission.skillInvocation { skillSession.snapshots[invocation.skill.name] = invocation.skill }
        let configuration = agentConfiguration(client: client, model: model)
        submission.latency.mark(.agentConfigured)
        submission.latency.mark(.manifestsStarted)
        await withTaskGroup(of: Void.self) { group in
            for svc in attachedServices { group.addTask { _ = await svc.loadManifest(reason: .attach) } }
        }
        submission.latency.mark(.manifestsReady)
        let turnState = await promptTurnState()
        submission.latency.mark(.promptReady)
        let attachedLog = attachedServices.isEmpty ? "none" : attachedServices.map(\.domain).joined(separator: ",")
        Log.session.info("Conversation.runOne prompt id=\(id) attached=\(attachedLog) model=\(model.id) intentChars=\(submission.text.count) turnStateChars=\(turnState.jsonString().count) attachments=\(submission.attachments.count)")
        for definition in attachedServices.map(\.definition) {
            let actions = definition.actions
                .map(\.id)
                .joined(separator: ",")
            Log.session.info("Conversation.runOne service=\(definition.domain) actions=[\(actions)]")
        }
        let continuing = if case .retry = submission.kind { true } else { false }
        let backgroundJob = if case .background(let jobID) = submission.kind { jobID } else { String?.none }
        let turnID = if case .user = submission.kind { transcript.last(where: { $0.isUserInitiated })?.id } else { submission.id.rawValue }
        submission.latency.bindTurn(turnID)
        submission.latency.mark(.agentSubmitted)
        let result: ConversationRunResult
        do {
            try await durablePreparation?.value
            try Task.checkCancellation()
            if submissionPresentation.isCancelled {
                result = ConversationRunResult(outcome: .aborted)
                await receiveAgentEvent(.runFinished(result))
            } else {
                result = try await LogContext.$turnID.withValue(turnID) {
                    try await LogContext.$latency.withValue(submission.latency) {
                        try await submit(ConversationInput(
                            text: submission.text,
                            attachments: submission.attachments,
                            turnState: turnState
                        ), submissionID: submission.id, configuration: configuration, continuing: continuing, backgroundJob: backgroundJob)
                    }
                }
            }
        } catch {
            let cancelled = error is CancellationError || submissionPresentation.isCancelled
            submissionPresentation = cancelled ? .cancelled : .completed
            let message = cancelled ? "aborted" : error.localizedDescription
            Log.session.error("Conversation.runOne rejected id=\(id) error=\(message)")
            if !cancelled { notice = .outsideTurn(message) }
            submission.latency.finish(outcome: cancelled ? "cancelled" : "rejected", client: client.id, model: model.id)
            submissions.resolve(submission, error: message, failureKind: nil, cancelled: cancelled)
            return
        }
        submissionResult = result
        if let backgroundJob {
            if result.outcome != .aborted { backgroundExecutions.markDelivered(backgroundJob) }
            dropSilentBackgroundTurn()
        }
        let sealedAt = Date()
        let err = result.errorMessage
        let failureKind = result.failureKind
        markActivity(sealedAt)
        if let err, err != "aborted" {
            Log.session.error("Conversation.runOne agent error: \(err)")
            notice = .turnFailed(Self.userFacingError(err, kind: failureKind))
        }
        let outcomeName = if err == "aborted" {
            "aborted"
        } else if Task.isCancelled {
            "cancelled"
        } else if err != nil {
            "error"
        } else {
            "completed"
        }
        submission.latency.finish(outcome: outcomeName, client: client.id, model: model.id)
        submissions.resolve(
            submission,
            error: err,
            failureKind: failureKind,
            cancelled: Task.isCancelled || err == "aborted"
        )
        Log.session.info("Conversation.runOne end id=\(id) outcome=\(outcomeName)")
    }

    func setAttachedServices(_ services: [Service]) {
        serviceAttachments.set(services)
    }

    func attachedService(domain: String) -> Service? {
        serviceAttachments.service(domain: domain)
    }

    @discardableResult
    func attachService(_ service: Service) -> Bool {
        serviceAttachments.attach(service)
    }

    @discardableResult
    func attachServiceDomains(_ domains: [String]) -> Bool {
        serviceAttachments.attach(domains: domains)
    }

    var monoRepositoryRevision: UInt64 { serviceManager.monoRepositoryRevision }

    var serviceBootstrapRevision: String {
        "\(id.uuidString):\(monoRepositoryRevision):\(attachedServices.map(\.domain).joined(separator: ","))"
    }

    func promptTurnState() async -> JSONValue {
        let attached = attachedServices.map { $0.snapshot(attached: true) }
        let grantedFolders = DeviceFolderStore.shared.grants(for: scope.profileID)
        var turnSkills: [Skill] = []
        var skillConflicts: [String] = []
        do {
            let catalog = try await skillsMount.catalog()
            turnSkills = skillsMount.entries(in: catalog).map(\.skill)
            skillConflicts = catalog.conflicts.filter { $0.selectedSourceID == nil }.map(\.name)
        } catch {
            Log.session.warning("Conversation.runOne skills unavailable id=\(id) fallback=empty", error: error)
        }
        return ConversationPromptState.turn(
            skills: turnSkills,
            skillConflicts: skillConflicts,
            services: attached,
            fileRoots: fileSystemMounts.compactMap { $0.objectValue?["path"]?.stringValue }.filter { !$0.isEmpty },
            grantedFolders: grantedFolders,
            filePaths: referencedFiles.compactMap(\.virtualPath),
            isTemporary: isTemporary,
            responseLanguage: AppLocale.shared.responseLanguage,
            children: conversationManager?.children(of: self) ?? [],
            deviceID: Device.qualifiedID,
            profileID: scope.profileID?.uuidString ?? "temporary:\(scope.generation.uuidString)"
        )
    }

    var systemPromptMemory: String {
        memorySnapshot ?? UserMemory.shared.text
    }

    private func freezeMemorySnapshot() async throws {
        guard StorageRoot.currentScope == scope else { throw RuntimeError.bridge("Conversation Profile is no longer active") }
        UserMemory.shared.reload()
        try await UserMemory.shared.waitUntilCurrent()
        guard StorageRoot.currentScope == scope else { throw RuntimeError.bridge("Conversation Profile changed while loading documents") }
        guard memorySnapshot == nil else { return }
        let memory = UserMemory.shared.text
        memorySnapshot = memory
        Log.session.info("Conversation.memorySnapshot id=\(id) chars=\(memory.count)")
    }
}

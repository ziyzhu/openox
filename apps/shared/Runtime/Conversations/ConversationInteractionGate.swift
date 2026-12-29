import Foundation
import Observation

@MainActor
@Observable
final class ConversationInteractionGate {
    typealias PendingPrompt = Conversation.PendingPrompt
    typealias PendingServiceControl = Conversation.PendingServiceControl

    private enum PromptResult {
        case answered(String)
        case cancelled
    }

    private enum Waiter {
        case prompt(PendingPrompt, CheckedContinuation<PromptResult, Never>, backgroundRun: StepID?)
        case serviceControl(PendingServiceControl, CheckedContinuation<JSONValue?, Never>, backgroundRun: StepID?)

        var backgroundRun: StepID? {
            switch self {
            case .prompt(_, _, let run), .serviceControl(_, _, let run): run
            }
        }

        var interaction: Conversation.Interaction {
            switch self {
            case .prompt(let prompt, _, _): .prompt(prompt)
            case .serviceControl(let control, _, _): .serviceControl(control)
            }
        }

        var id: UUID {
            switch self {
            case .prompt(let prompt, _, _): prompt.id
            case .serviceControl(let control, _, _): control.id
            }
        }

        var attention: ConversationAttention {
            switch interaction {
            case .prompt(let prompt) where prompt.kind == .permission: .permissionNeeded
            case .prompt: .inputNeeded
            case .serviceControl(let control):
                switch control.control {
                case .login: .loginNeeded
                case .botControl: .verificationNeeded
                case .payment: .paymentNeeded
                }
            }
        }

        var serviceDomain: String? {
            guard case .serviceControl(let control, _, _) = self else { return nil }
            return control.control.domain
        }

        func cancel() {
            switch self {
            case .prompt(_, let continuation, _):
                continuation.resume(returning: .cancelled)
            case .serviceControl(_, let continuation, _): continuation.resume(returning: nil)
            }
        }
    }

    private enum State {
        case idle
        case presenting(Waiter, queued: [Waiter])
    }

    private unowned let conversation: Conversation
    private let feedback: any ConversationFeedback
    private let present: (Conversation.Interaction) -> Void
    private let settle: () -> Void
    private let dismiss: () -> Void
    private let answered: () -> Void
    private var state = State.idle
    private var attentionNotificationID: String?

    init(
        conversation: Conversation,
        feedback: any ConversationFeedback,
        present: @escaping (Conversation.Interaction) -> Void,
        settle: @escaping () -> Void,
        dismiss: @escaping () -> Void,
        answered: @escaping () -> Void
    ) {
        self.conversation = conversation
        self.feedback = feedback
        self.present = present
        self.settle = settle
        self.dismiss = dismiss
        self.answered = answered
    }

    private var serviceManager: ServiceManager { conversation.serviceManager }

    var interaction: Conversation.Interaction? {
        guard case .presenting(let waiter, _) = state else { return nil }
        return waiter.interaction
    }

    private var activeID: UUID? {
        guard case .presenting(let waiter, _) = state else { return nil }
        return waiter.id
    }

    func resolveServiceControl(id controlID: UUID, result: JSONValue?) {
        guard case .presenting(.serviceControl(let control, let continuation, _), let queued) = state else {
            Log.session.warning("Conversation.resolveServiceControl ignored id=\(controlID) reason=no-active-service-control")
            return
        }
        guard control.id == controlID else {
            Log.session.warning("Conversation.resolveServiceControl ignored id=\(controlID) active=\(control.id) reason=id-mismatch")
            return
        }
        advance(queued)
        continuation.resume(returning: result)
        Log.session.info("Conversation.resolveServiceControl id=\(controlID) succeeded=\(result != nil)")
    }

    func waitForServiceControl(_ control: PendingServiceControl) async -> JSONValue? {
        guard canPresent("serviceControl") else { return nil }
        return await withTaskCancellationHandler {
            await withCheckedContinuation { continuation in
                let run = conversation.backgroundRun
                guard !Task.isCancelled, conversation.isBusy || run != nil else {
                    continuation.resume(returning: nil)
                    return
                }
                enqueue(.serviceControl(control, continuation, backgroundRun: run))
            }
        } onCancel: {
            Task { @MainActor [weak self] in self?.cancel(id: control.id) }
        }
    }

    private func enqueue(_ waiter: Waiter) {
        guard case .presenting(let active, let queued) = state else {
            activate(waiter, queued: [])
            return
        }
        state = .presenting(active, queued: queued + [waiter])
        Log.session.info("Conversation.interaction queued id=\(waiter.id) depth=\(queued.count + 1)")
    }

    private func activate(_ waiter: Waiter, queued: [Waiter]) {
        state = .presenting(waiter, queued: queued)
        present(waiter.interaction)
        Log.session.info("Conversation.interaction active id=\(waiter.id) queued=\(queued.count)")
        observeActionPolicy()
        announce(waiter.attention, key: waiter.id.uuidString) { [weak self] in self?.activeID == waiter.id }
    }

    func notifyPending() {
        guard case .presenting(let waiter, _) = state,
              attentionNotificationID == nil,
              feedback.isBackground else { return }
        deliverAttentionNotification(waiter.attention, key: waiter.id.uuidString) { [weak self] in self?.activeID == waiter.id }
    }

    private func observeActionPolicy() {
        guard case .presenting(.prompt(let prompt, _, _), _) = state,
              let approval = prompt.autoApproval else { return }
        let policy = withObservationTracking {
            serviceManager.actionPolicy(for: approval.action, default: approval.defaultPolicy)
        } onChange: { [weak self] in
            Task { @MainActor [weak self] in
                guard let self, self.activeID == prompt.id else { return }
                self.observeActionPolicy()
            }
        }
        switch policy {
        case .allow:
            Log.session.info("Conversation.interaction policyResolved id=\(prompt.id) action=\(approval.action) policy=allow")
            resolvePrompt(blockId: prompt.id, answer: approval.approve)
        case .block:
            Log.session.info("Conversation.interaction policyResolved id=\(prompt.id) action=\(approval.action) policy=block")
            resolvePrompt(blockId: prompt.id, answer: approval.deny)
        case .ask:
            break
        }
    }

    private func advance(_ queued: [Waiter]) {
        state = .idle
        clearAttentionNotification()
        var remaining = queued[...]
        while let waiter = remaining.popFirst() {
            if case .prompt(let prompt, let continuation, _) = waiter,
               let approval = prompt.autoApproval {
                switch serviceManager.actionPolicy(for: approval.action, default: approval.defaultPolicy) {
                case .allow:
                    Log.session.info("Conversation.interaction policyResolved id=\(prompt.id) action=\(approval.action) policy=allow")
                    continuation.resume(returning: .answered(approval.approve))
                    continue
                case .block:
                    Log.session.info("Conversation.interaction policyResolved id=\(prompt.id) action=\(approval.action) policy=block")
                    continuation.resume(returning: .answered(approval.deny))
                    continue
                case .ask:
                    break
                }
            }
            activate(waiter, queued: Array(remaining))
            return
        }
        settle()
    }

    func cancelAll() {
        clearAttentionNotification()
        let waiters: [Waiter] = if case .presenting(let active, let queued) = state { [active] + queued } else { [] }
        state = .idle
        dismiss()
        for waiter in waiters { waiter.cancel() }
        if !waiters.isEmpty {
            Log.session.info("Conversation.interaction canceled count=\(waiters.count)")
        }
    }

    func cancel(run: StepID) {
        cancel(reason: "backgroundRun") { $0.backgroundRun == run }
    }

    private func cancel(id: UUID) {
        cancel(reason: "task") { $0.id == id }
    }

    func cancelServiceInteractions(domains: Set<String>) {
        guard !domains.isEmpty else { return }
        cancel(reason: "domains=\(domains.sorted().joined(separator: ","))") { $0.serviceDomain.map(domains.contains) == true }
    }

    private func cancel(reason: String, _ matches: (Waiter) -> Bool) {
        guard case .presenting(let active, let queued) = state else { return }
        let removedActive = matches(active)
        let cancelled = (removedActive ? [active] : []) + queued.filter(matches)
        guard !cancelled.isEmpty else { return }
        let remaining = queued.filter { !matches($0) }
        state = removedActive ? .idle : .presenting(active, queued: remaining)
        for waiter in cancelled { waiter.cancel() }
        Log.session.info("Conversation.interactions canceled \(reason) count=\(cancelled.count)")
        if removedActive { advance(remaining) }
    }

    @discardableResult
    func awaitPrompt(
        prompt: String,
        options: [String],
        kind: ConversationPromptKind = .choice,
        allowsCustomAnswer: Bool = false,
        presentation: ConversationPromptPresentation = .conversation,
        autoApproval: PendingPrompt.AutoApproval? = nil,
        form: UserInputRequest? = nil,
        permission: PermissionPresentation? = nil
    ) async -> String {
        let pending = PendingPrompt(
            id: UUID(),
            kind: kind,
            prompt: prompt,
            options: options,
            presentation: presentation,
            allowsCustomAnswer: allowsCustomAnswer,
            autoApproval: autoApproval,
            form: form,
            permission: permission
        )
        Log.session.info("Conversation.awaitPrompt id=\(conversation.id) kind=\(kind.rawValue) presentation=\(String(describing: presentation)) options=\(options.count)")
        let result = await waitForPrompt(pending)
        answered()
        switch result {
        case .answered(let answer): return answer
        case .cancelled: return Conversation.abortedAnswer
        }
    }

    func resolvePrompt(blockId: UUID, answer: String) {
        guard case .presenting(.prompt(let prompt, let continuation, _), let queued) = state,
              prompt.id == blockId else { return }
        var resolvedAnswer = answer
        if let approval = prompt.autoApproval,
           answer == approval.alwaysApprove,
           !serviceManager.setActionPolicy(.allow, for: approval.action) {
            resolvedAnswer = approval.deny
        }
        advance(queued)
        continuation.resume(returning: .answered(resolvedAnswer))
    }

    private func waitForPrompt(_ prompt: PendingPrompt) async -> PromptResult {
        guard canPresent(prompt.kind.rawValue) else { return .cancelled }
        return await withTaskCancellationHandler {
            await withCheckedContinuation { continuation in
                let run = conversation.backgroundRun
                if Task.isCancelled {
                    continuation.resume(returning: .cancelled)
                } else if !conversation.isBusy, run == nil {
                    Log.session.error("Conversation prompt outside run id=\(conversation.id) block=\(prompt.id)")
                    continuation.resume(returning: .cancelled)
                } else {
                    enqueue(.prompt(prompt, continuation, backgroundRun: run))
                }
            }
        } onCancel: {
            Task { @MainActor [weak self] in self?.cancel(id: prompt.id) }
        }
    }

    private func canPresent(_ kind: String) -> Bool {
        guard conversation.presentsInteractions else {
            Log.session.warning("Conversation.interaction refused id=\(conversation.id) kind=\(kind) reason=no-visible-conversation")
            return false
        }
        return true
    }

    func requireApproval(
        action: String,
        defaultPolicy: ActionPolicy? = nil,
        args: Any?,
        purpose: String?,
        prompt: String?
    ) async throws {
        switch await requestApproval(
            action: action,
            defaultPolicy: defaultPolicy,
            args: args,
            purpose: purpose,
            prompt: prompt
        ) {
        case .approved: return
        case .denied: throw OxFunctionError(code: "permission_denied", message: "\(action): the user declined.", recovery: "Stop. Do not repeat the action unless the user asks.")
        case .blocked: throw OxFunctionError(code: "permission_denied", message: "\(action): the user blocked this Action in Settings.", recovery: "Do not bypass the policy. Ask the user to change it in Settings only if they want to allow this action.")
        case .stopped where !conversation.presentsInteractions && !Task.isCancelled:
            throw OxFunctionError(code: "permission_required", message: "\(action): needs the user's permission, and this script has no conversation to ask in.", recovery: "Rerun with --conversation <id> to ask in that conversation, or have the user allow this Action in Settings.")
        case .stopped: throw OxFunctionError(code: "cancelled", message: "\(action): the user stopped before answering.", recovery: "Stop. Do not reopen the request unless the user asks.")
        }
    }

    private func requestApproval(
        action: String,
        defaultPolicy: ActionPolicy? = nil,
        args: Any? = nil,
        purpose: String? = nil,
        prompt: String? = nil
    ) async -> ActionApproval.Outcome {
        await ActionApproval(serviceManager: serviceManager, ownerID: conversation.id, resolveService: { self.conversation.attachedService(domain: $0) }).request(
            action: action,
            defaultPolicy: defaultPolicy,
            args: args,
            purpose: purpose,
            prompt: prompt
        ) { request in
            let answer = await awaitPrompt(
                prompt: request.prompt,
                options: request.options,
                kind: .permission,
                presentation: .application,
                autoApproval: PendingPrompt.AutoApproval(
                    action: request.action,
                    defaultPolicy: defaultPolicy,
                    approve: request.approve,
                    alwaysApprove: request.alwaysApprove,
                    deny: request.deny
                ),
                permission: request.presentation
            )
            return answer == Conversation.abortedAnswer ? nil : answer
        }
    }

    func announce(_ attention: ConversationAttention, key: String, isPending: @escaping @MainActor () -> Bool) {
        guard feedback.isBackground else {
            feedback.showInApp(conversationID: conversation.id, title: conversation.title, body: attention.body)
            return
        }
        guard attentionNotificationID == nil else { return }
        deliverAttentionNotification(attention, key: key, isPending: isPending)
    }

    private func deliverAttentionNotification(_ attention: ConversationAttention, key: String, isPending: @escaping @MainActor () -> Bool) {
        let identifier = "conversation.attention.\(conversation.id.uuidString).\(key)"
        attentionNotificationID = identifier
        let notificationTitle = conversation.title
        Task { [self] in
            do {
                let delivered = try await feedback.notifyAttention(
                    conversationID: conversation.id,
                    identifier: identifier,
                    title: notificationTitle,
                    body: attention.body,
                    isCurrent: { [weak self] in
                        isPending() && self?.feedback.isBackground == true
                    }
                )
                Log.session.info("Conversation.attentionNotify id=\(key) attention=\(attention.rawValue) delivered=\(delivered)")
            } catch {
                Log.session.error("Conversation.attentionNotify failed id=\(key)", error: error)
            }
        }
    }

    func clearAttentionNotification() {
        guard let identifier = attentionNotificationID else { return }
        attentionNotificationID = nil
        feedback.dismissAttention(identifier: identifier)
        Log.session.info("Conversation.attentionNotify cleared id=\(identifier)")
    }
}

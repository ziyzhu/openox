import Foundation
import Observation

@MainActor
@Observable
final class ConversationSubmissionQueue {
    struct Submission {
        enum Kind: Equatable {
            case user
            case browse(URL)
            case system(resume: TurnID?)
            case retry(resume: TurnID)
            case background(jobID: String)
        }

        enum Steer {
            case sending
            case pending
            case withdrawing
        }

        enum State: Equatable {
            case queued
            case steering(Steer)
            case posted
            case consumed
            case cancelled
        }

        let id: SubmissionID
        let kind: Kind
        let text: String
        let attachments: [FileItem]
        let skillInvocation: UserSkillInvocation?
        let latency: TurnLatencyTrace
        var state: State

        var isSteering: Bool {
            if case .steering = state { true } else { false }
        }

        var isBackground: Bool {
            if case .background = kind { true } else { false }
        }

        var isEditable: Bool {
            kind == .user && skillInvocation == nil && UserInteractionResponse.parse(text) == nil
        }

        var needsPosting: Bool {
            switch kind {
            case .user, .browse: state == .queued
            case .system, .retry, .background: false
            }
        }

        var queuedMessage: Conversation.QueuedMessage? {
            let delivery: Conversation.QueuedMessage.Delivery
            let canEdit: Bool
            switch state {
            case .steering(let steer):
                delivery = .steering
                canEdit = isEditable && steer == .pending
            case .queued where needsPosting:
                delivery = .queued
                canEdit = isEditable
            case .queued, .posted, .consumed, .cancelled: return nil
            }
            return Conversation.QueuedMessage(id: id.rawValue, text: text, attachments: attachments, skillInvocation: skillInvocation, delivery: delivery, canEdit: canEdit)
        }

        mutating func post() {
            guard needsPosting else { return }
            state = .posted
        }

        mutating func consume() {
            state = .consumed
        }
    }

    private(set) var submissions: [Submission] = []
    @ObservationIgnored private var waiters: [SubmissionID: CheckedContinuation<ConversationSubmissionOutcome, Never>] = [:]
    @ObservationIgnored private unowned let conversation: Conversation
    @ObservationIgnored private let responseText: (SubmissionID) -> String

    init(conversation: Conversation, responseText: @escaping (SubmissionID) -> String) {
        self.conversation = conversation
        self.responseText = responseText
    }

    var isEmpty: Bool { submissions.isEmpty }
    var count: Int { submissions.count }
    var next: Submission? {
        submissions.first { !$0.isSteering && !$0.isBackground } ?? submissions.first { !$0.isSteering }
    }
    var hasBackground: Bool { submissions.contains(where: \.isBackground) }
    func hasBackground(_ jobID: String) -> Bool { submissions.contains { $0.kind == .background(jobID: jobID) } }
    var isSteering: Bool { submissions.contains(where: \.isSteering) }
    var queuedMessages: [Conversation.QueuedMessage] { submissions.compactMap(\.queuedMessage) }

    func queued(_ id: UUID) -> Submission? {
        submissions.first { $0.id.rawValue == id && $0.needsPosting }
    }

    func append(_ submission: Submission) {
        submissions.append(submission)
    }

    func submission(_ id: SubmissionID) -> Submission? {
        submissions.first { $0.id == id }
    }

    func state(of id: SubmissionID) -> Submission.State? {
        submission(id)?.state
    }

    @discardableResult
    func advanceSteer(_ id: SubmissionID, from: Submission.Steer, to: Submission.Steer) -> Bool {
        guard let index = submissions.firstIndex(where: { $0.id == id && $0.state == .steering(from) }) else { return false }
        submissions[index].state = .steering(to)
        return true
    }

    func takeSteering() -> Submission? {
        guard let index = submissions.firstIndex(where: \.isSteering) else { return nil }
        return submissions.remove(at: index)
    }

    func unsteer(_ id: SubmissionID) -> Bool {
        guard let index = submissions.firstIndex(where: { $0.id == id && $0.isSteering }) else { return false }
        submissions[index].state = .queued
        return true
    }

    func unsteerAll() -> Int {
        let indices = submissions.indices.filter { submissions[$0].isSteering && submissions[$0].state != .steering(.withdrawing) }
        for index in indices { submissions[index].state = .queued }
        return indices.count
    }

    func take(_ id: SubmissionID) -> Submission? {
        guard let index = submissions.firstIndex(where: { $0.id == id }) else { return nil }
        return submissions.remove(at: index)
    }

    func remove(_ id: SubmissionID) {
        submissions.removeAll { $0.id == id }
    }

    func drain() -> [Submission] {
        let drained = submissions
        submissions.removeAll()
        return drained
    }

    func wait(for id: SubmissionID, _ continuation: CheckedContinuation<ConversationSubmissionOutcome, Never>) {
        waiters[id] = continuation
    }

    func detach(_ id: SubmissionID) {
        guard let continuation = waiters.removeValue(forKey: id) else { return }
        continuation.resume(returning: .cancelled)
        Log.session.info("Conversation.submitAndWait detached id=\(conversation.id) submission=\(id.rawValue) busy=\(conversation.isBusy)")
    }

    func cancelWaiters() {
        let cancelled = waiters.values
        waiters.removeAll()
        for continuation in cancelled { continuation.resume(returning: .cancelled) }
    }

    func resolve(
        _ submission: Submission,
        error: String?,
        failureKind: LLMFailureKind?,
        cancelled: Bool
    ) {
        guard let continuation = waiters.removeValue(forKey: submission.id) else { return }
        let outcome: ConversationSubmissionOutcome
        if cancelled {
            outcome = .cancelled
        } else if let error {
            outcome = .failed(Conversation.userFacingError(error, kind: failureKind))
        } else {
            let response = responseText(submission.id)
            outcome = response.isEmpty
                ? .failed("Ox finished without a text response.")
                : .completed(response)
        }
        continuation.resume(returning: outcome)
        Log.session.info("Conversation.submitAndWait resolved id=\(conversation.id) submission=\(submission.id.rawValue) outcome=\(outcome.logLabel)")
    }
}

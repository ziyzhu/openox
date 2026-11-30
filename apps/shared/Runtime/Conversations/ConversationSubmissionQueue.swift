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
        }

        enum State {
            case queued
            case steering
            case posted
            case consumed
            case cancelled
        }

        let id: SubmissionID
        let kind: Kind
        let text: String
        let attachments: [FileItem]
        let skillInvocation: UserSkillInvocation?
        var scheduleName: String? = nil
        let latency: TurnLatencyTrace
        var state: State

        var needsPosting: Bool {
            switch kind {
            case .user, .browse: state == .queued
            case .system, .retry: false
            }
        }

        var queuedMessage: Conversation.QueuedMessage? {
            let delivery: Conversation.QueuedMessage.Delivery
            switch state {
            case .steering: delivery = .steering
            case .queued where needsPosting: delivery = .queued
            case .queued, .posted, .consumed, .cancelled: return nil
            }
            return Conversation.QueuedMessage(id: id.rawValue, text: text, attachments: attachments, skillInvocation: skillInvocation, scheduleName: scheduleName, delivery: delivery)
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
    var next: Submission? { submissions.first { $0.state != .steering } }
    var isSteering: Bool { submissions.contains { $0.state == .steering } }
    var queuedMessages: [Conversation.QueuedMessage] { submissions.compactMap(\.queuedMessage) }

    func queued(_ id: UUID) -> Submission? {
        submissions.first { $0.id.rawValue == id && $0.needsPosting }
    }

    func append(_ submission: Submission) {
        submissions.append(submission)
    }

    func isSteering(_ id: SubmissionID) -> Bool {
        submissions.contains { $0.id == id && $0.state == .steering }
    }

    func takeSteering() -> Submission? {
        guard let index = submissions.firstIndex(where: { $0.state == .steering }) else { return nil }
        return submissions.remove(at: index)
    }

    func unsteer(_ id: SubmissionID) -> Bool {
        guard let index = submissions.firstIndex(where: { $0.id == id && $0.state == .steering }) else { return false }
        submissions[index].state = .queued
        return true
    }

    func unsteerAll() -> Int {
        let indices = submissions.indices.filter { submissions[$0].state == .steering }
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

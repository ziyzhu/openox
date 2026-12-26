@preconcurrency import BackgroundTasks
import Foundation
import UIKit

protocol ContinuedProcessing: AnyObject {
    var progress: Progress { get }
    var expirationHandler: (() -> Void)? { get set }
    func updateTitle(_ title: String, subtitle: String)
    func setTaskCompleted(success: Bool)
}

extension BGContinuedProcessingTask: ContinuedProcessing {}

@MainActor
final class IOSConversationBackgroundLease: ConversationBackgroundLease {
    static let shared = IOSConversationBackgroundLease()

    private struct Member {
        let conversationID: UUID
        let title: @MainActor () -> String
        let onExpiration: @MainActor () -> Bool
        var steppedAt: ContinuousClock.Instant?

        static let stepInterval = Duration.seconds(1)

        mutating func step(at now: ContinuousClock.Instant) -> Bool {
            if let steppedAt, steppedAt.duration(to: now) < Self.stepInterval { return false }
            steppedAt = now
            return true
        }
    }

    private struct Crew {
        var members: [RunID: Member]
        var awaiting: [RunID: Member] = [:]
        var joined: Set<RunID>
        let submittedAt: Date
        private(set) var completed: Int64 = 0

        static let total: Int64 = 1_000_000
        static let remainingShare: Int64 = 2_000

        var percent: Int64 { completed * 100 / Self.total }

        mutating func step(at now: ContinuousClock.Instant) -> Bool {
            let stepped = members.keys.reduce(false) { stepped, runID in members[runID]?.step(at: now) == true || stepped }
            if stepped { advance() }
            return stepped
        }

        mutating func step(runID: RunID, at now: ContinuousClock.Instant) -> Bool {
            guard members[runID]?.step(at: now) == true else { return false }
            advance()
            return true
        }

        private mutating func advance() {
            let remaining = Self.total - 1 - completed
            completed += min(remaining, max(1, remaining / Self.remainingShare))
        }

        var title: String {
            guard members.isEmpty, !awaiting.isEmpty else { return IOSConversationBackgroundLease.title }
            return L10n.string("Waiting for you", comment: "Background progress title while Ox pauses conversations until the person answers.")
        }

        var subtitle: String {
            let shown = Array((members.isEmpty ? awaiting : members).values)
            let count = Set(shown.map(\.conversationID)).count
            if count == 1, let member = shown.first { return member.title() }
            return L10n.string("\(count) conversations", comment: "Background progress subtitle while several conversations keep running.")
        }
    }

    private enum State {
        case unregistered
        case idle
        case submitted(Crew)
        case running(any ContinuedProcessing, Crew)
        case paused(any ContinuedProcessing, Crew, release: Task<Void, Never>)
        case rejected
    }

    private let identifier = "\(Bundle.main.bundleIdentifier ?? "ai.openox").conversation.lease"
    private let pauseGrace = Duration.seconds(10)
    private let heartbeatInterval = Duration.seconds(3)
    private let backgroundReportInterval = Duration.seconds(15)
    private var state = State.unregistered
    private var backgroundObservers: [NSObjectProtocol] = []

    private var stateName: String {
        switch state {
        case .unregistered: "unregistered"
        case .idle: "idle"
        case .submitted: "submitted"
        case .running: "running"
        case .paused: "paused"
        case .rejected: "rejected"
        }
    }

    var isHeld: Bool {
        switch state {
        case .submitted, .running, .paused: true
        case .unregistered, .idle, .rejected: false
        }
    }

    private static var title: String {
        L10n.string("Ox is plowing", comment: "Background progress title while Ox keeps conversations running. Playful wording for busy working; adapt rather than translate literally.")
    }

    func join(runID: RunID, conversationID: UUID, title: @escaping @MainActor () -> String, onExpiration: @escaping @MainActor () -> Bool) {
        let member = Member(conversationID: conversationID, title: title, onExpiration: onExpiration)
        if case .unregistered = state { register() }
        switch state {
        case .unregistered, .rejected:
            Log.session.error("ConversationBackground.join rejected conversation=\(conversationID) run=\(runID.rawValue) task=\(identifier)")
        case .idle:
            submit(Crew(members: [runID: member], joined: [runID], submittedAt: Date()), runID: runID, conversationID: conversationID)
        case .submitted(var crew):
            crew.members[runID] = crew.members[runID] ?? member
            crew.joined.insert(runID)
            state = .submitted(crew)
            Log.session.info("ConversationBackground.join conversation=\(conversationID) run=\(runID.rawValue) members=\(crew.members.count) state=submitted")
        case .running(let task, var crew):
            crew.members[runID] = crew.members[runID] ?? crew.awaiting.removeValue(forKey: runID) ?? member
            crew.joined.insert(runID)
            state = .running(task, crew)
            present(task, crew)
            Log.session.info("ConversationBackground.join conversation=\(conversationID) run=\(runID.rawValue) members=\(crew.members.count) percent=\(crew.percent) state=running")
        case .paused(let task, var crew, let release):
            release.cancel()
            crew.members[runID] = crew.awaiting.removeValue(forKey: runID) ?? member
            crew.joined.insert(runID)
            state = .running(task, crew)
            present(task, crew)
            Log.session.info("ConversationBackground.resume conversation=\(conversationID) run=\(runID.rawValue) members=\(crew.members.count) percent=\(crew.percent) task=\(identifier)")
        }
    }

    func advance(runID: RunID) {
        guard case .running(let task, var crew) = state,
              crew.step(runID: runID, at: .now) else { return }
        state = .running(task, crew)
        present(task, crew)
    }

    func pause(runID: RunID) {
        if case .paused = state { return }
        guard case .running(let task, var crew) = state else {
            leave(runID: runID)
            return
        }
        guard let member = crew.members.removeValue(forKey: runID) else { return }
        crew.awaiting[runID] = member
        Log.session.info("ConversationBackground.pause conversation=\(member.conversationID) run=\(runID.rawValue) members=\(crew.members.count)")
        guard crew.members.isEmpty else {
            state = .running(task, crew)
            present(task, crew)
            return
        }
        hold(task, crew)
    }

    func leave(runID: RunID) {
        switch state {
        case .unregistered, .idle, .rejected:
            return
        case .submitted(var crew):
            guard let member = crew.members.removeValue(forKey: runID) else { return }
            Log.session.info("ConversationBackground.leave conversation=\(member.conversationID) run=\(runID.rawValue) members=\(crew.members.count) state=submitted")
            guard crew.members.isEmpty else {
                state = .submitted(crew)
                return
            }
            BGTaskScheduler.shared.cancel(taskRequestWithIdentifier: identifier)
            state = .idle
            Log.session.info("ConversationBackground.cancel task=\(identifier)")
        case .running(let task, var crew):
            guard let member = crew.members.removeValue(forKey: runID) ?? crew.awaiting.removeValue(forKey: runID) else { return }
            Log.session.info("ConversationBackground.leave conversation=\(member.conversationID) run=\(runID.rawValue) members=\(crew.members.count) awaiting=\(crew.awaiting.count) state=running")
            guard crew.members.isEmpty else {
                state = .running(task, crew)
                present(task, crew)
                return
            }
            guard crew.awaiting.isEmpty else {
                hold(task, crew)
                return
            }
            finish(task, crew)
        case .paused(let task, var crew, let release):
            guard let member = crew.awaiting.removeValue(forKey: runID) else { return }
            Log.session.info("ConversationBackground.leave conversation=\(member.conversationID) run=\(runID.rawValue) awaiting=\(crew.awaiting.count) state=paused")
            guard crew.awaiting.isEmpty else {
                state = .paused(task, crew, release: release)
                present(task, crew)
                return
            }
            release.cancel()
            finish(task, crew)
        }
    }

    private func hold(_ task: any ContinuedProcessing, _ crew: Crew) {
        let release = Task { @MainActor [weak self, pauseGrace] in
            guard (try? await Task.sleep(for: pauseGrace)) != nil, !Task.isCancelled else { return }
            self?.release()
        }
        state = .paused(task, crew, release: release)
        present(task, crew)
        Log.session.info("ConversationBackground.hold task=\(identifier) awaiting=\(crew.awaiting.count) graceMs=\(pauseGrace.components.seconds * 1_000)")
    }

    private func release() {
        guard case .paused(let task, let crew, _) = state else { return }
        Log.session.info("ConversationBackground.release task=\(identifier) graceMs=\(pauseGrace.components.seconds * 1_000)")
        finish(task, crew)
    }

    private func finish(_ task: any ContinuedProcessing, _ crew: Crew) {
        task.progress.completedUnitCount = Crew.total
        task.setTaskCompleted(success: true)
        state = .idle
        SuspensionGuard.uncover(expired: false)
        Log.session.info("ConversationBackground.finish task=\(identifier) runs=\(crew.joined.count) elapsedMs=\(Self.elapsedMs(since: crew.submittedAt))")
    }

    private func register() {
        let registered = BGTaskScheduler.shared.register(forTaskWithIdentifier: identifier, using: .main) { [weak self] task in
            MainActor.assumeIsolated { self?.receive(task) }
        }
        state = registered ? .idle : .rejected
        if !registered { Log.session.error("ConversationBackground.register rejected task=\(identifier)") }
        observeApplicationState()
    }

    private func observeApplicationState() {
        let center = NotificationCenter.default
        backgroundObservers = [
            center.addObserver(forName: UIApplication.didEnterBackgroundNotification, object: nil, queue: .main) { [weak self] _ in
                MainActor.assumeIsolated { self?.reportApplicationState("background") }
            },
            center.addObserver(forName: UIApplication.willEnterForegroundNotification, object: nil, queue: .main) { [weak self] _ in
                MainActor.assumeIsolated { self?.reportApplicationState("foreground") }
            },
        ]
    }

    private func reportApplicationState(_ transition: String) {
        Log.session.info("ConversationBackground.app transition=\(transition) state=\(stateName) \(progressReport)")
    }

    private var progressReport: String {
        let crew: Crew? = switch state {
        case .submitted(let crew), .running(_, let crew), .paused(_, let crew, _): crew
        case .unregistered, .idle, .rejected: nil
        }
        guard let crew else { return "members=0" }
        let remaining = UIApplication.shared.backgroundTimeRemaining
        let remainingText = remaining == .greatestFiniteMagnitude ? "unlimited" : String(Int(remaining))
        return "members=\(crew.members.count) awaiting=\(crew.awaiting.count) completed=\(crew.completed) percent=\(crew.percent) elapsedMs=\(Self.elapsedMs(since: crew.submittedAt)) backgroundRemainingS=\(remainingText)"
    }

    private func submit(_ crew: Crew, runID: RunID, conversationID: UUID) {
        let request = BGContinuedProcessingTaskRequest(identifier: identifier, title: Self.title, subtitle: crew.subtitle)
        request.strategy = .queue
        do {
            try BGTaskScheduler.shared.submit(request)
            state = .submitted(crew)
            Log.session.info("ConversationBackground.submit conversation=\(conversationID) run=\(runID.rawValue) task=\(identifier) strategy=queue")
        } catch {
            state = .idle
            guard (error as? BGTaskScheduler.Error)?.code != .unavailable else {
                Log.session.info("ConversationBackground.submit unavailable conversation=\(conversationID) run=\(runID.rawValue) task=\(identifier)")
                #if DEBUG && targetEnvironment(simulator)
                guard SimEnv.backgroundLeaseSimulated else { return }
                state = .submitted(crew)
                start(SimulatedContinuedProcessingTask(expireAfter: SimEnv.backgroundLeaseExpiry), crew)
                #endif
                return
            }
            let failure = error as NSError
            Log.session.error("ConversationBackground.submit failed conversation=\(conversationID) run=\(runID.rawValue) task=\(identifier) domain=\(failure.domain) code=\(failure.code)", error: failure)
        }
    }

    private func receive(_ rawTask: BGTask) {
        guard let task = rawTask as? BGContinuedProcessingTask, case .submitted(let crew) = state else {
            rawTask.setTaskCompleted(success: true)
            Log.session.info("ConversationBackground.receive detached task=\(identifier)")
            return
        }
        start(task, crew)
    }

    private func start(_ task: any ContinuedProcessing, _ crew: Crew) {
        state = .running(task, crew)
        SuspensionGuard.cover()
        task.expirationHandler = { [weak self, identifier] in
            Log.session.warning("ConversationBackground.expirationSignal task=\(identifier)")
            Task { @MainActor in self?.expire() }
        }
        present(task, crew)
        beat(task)
        Log.session.info("ConversationBackground.start task=\(identifier) members=\(crew.members.count) latencyMs=\(Self.elapsedMs(since: crew.submittedAt))")
    }

    private func beat(_ task: any ContinuedProcessing) {
        Task { @MainActor [weak self, heartbeatInterval, backgroundReportInterval] in
            var reportedAt = ContinuousClock.now
            while (try? await Task.sleep(for: heartbeatInterval)) != nil {
                guard let self else { return }
                if UIApplication.shared.applicationState == .background, reportedAt.duration(to: .now) >= backgroundReportInterval {
                    reportedAt = .now
                    Log.session.info("ConversationBackground.heartbeat state=\(stateName) \(progressReport)")
                }
                switch state {
                case .running(let current, var crew) where current === task:
                    guard crew.step(at: .now) else { continue }
                    state = .running(task, crew)
                    present(task, crew)
                case .paused(let current, _, _) where current === task:
                    continue
                case .unregistered, .idle, .submitted, .running, .paused, .rejected:
                    Log.session.info("ConversationBackground.heartbeat stopped task=\(identifier)")
                    return
                }
            }
        }
    }

    private func expire() {
        SuspensionGuard.uncover(expired: true)
        if case .paused(let task, let crew, let release) = state {
            release.cancel()
            Log.session.info("ConversationBackground.expire task=\(identifier) members=0 awaiting=\(crew.awaiting.count) state=paused")
            finish(task, crew)
            return
        }
        guard case .running(let task, let crew) = state else { return }
        state = .idle
        let surviving = crew.members.values.map { $0.onExpiration() }.filter { $0 }.count
        let interrupted = crew.members.count - surviving
        Log.session.warning("ConversationBackground.expire task=\(identifier) members=\(crew.members.count) interrupted=\(interrupted) runs=\(crew.joined.count) percent=\(crew.percent) elapsedMs=\(Self.elapsedMs(since: crew.submittedAt))")
        guard interrupted > 0 else {
            task.progress.completedUnitCount = Crew.total
            task.setTaskCompleted(success: true)
            return
        }
        task.updateTitle(L10n.string("Open Ox to continue", comment: "Background progress title after iOS ends background time."), subtitle: crew.subtitle)
        task.setTaskCompleted(success: false)
    }

    private func present(_ task: any ContinuedProcessing, _ crew: Crew) {
        task.updateTitle(crew.title, subtitle: crew.subtitle)
        task.progress.totalUnitCount = Crew.total
        task.progress.completedUnitCount = crew.completed
        Log.session.debug("ConversationBackground.present title=\(crew.title) subtitle=\(crew.subtitle) percent=\(crew.percent) members=\(crew.members.count) awaiting=\(crew.awaiting.count)")
    }

    private static func elapsedMs(since date: Date) -> Int {
        Int(Date().timeIntervalSince(date) * 1_000)
    }
}

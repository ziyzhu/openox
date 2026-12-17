import Foundation
import Observation

nonisolated struct BackgroundJob: Identifiable, Equatable, Sendable {
    enum Status: String, Sendable {
        case scheduled, running, delivering, succeeded, failed, interrupted, cancelled

        var isPending: Bool { self == .scheduled || self == .running }
        var isTerminal: Bool { [.succeeded, .failed, .interrupted, .cancelled].contains(self) }
    }

    let id: String
    let purpose: String
    let status: Status
    let runAt: Date
    let repeatSchedule: String?
    let endedAt: Date?
    let output: String?
    let error: String?
    let truncated: Bool
    let awaitingDelivery: Bool
    let requestID: String

    var isCancellable: Bool { status.isPending || (repeatSchedule != nil && status == .delivering) }

    init?(_ value: JSONValue) {
        guard let fields = value.objectValue, let id = fields["jobId"]?.stringValue, let purpose = fields["purpose"]?.stringValue,
              let status = fields["status"]?.stringValue.flatMap(Status.init(rawValue:)),
              let runAt = fields["runAt"]?.doubleValue else { return nil }
        self.id = id
        self.purpose = purpose
        self.status = status
        self.runAt = Date(timeIntervalSince1970: runAt / 1_000)
        repeatSchedule = fields["repeat"]?.stringValue
        endedAt = fields["endedAt"]?.doubleValue.map { Date(timeIntervalSince1970: $0 / 1_000) }
        output = fields["output"]?.stringValue
        error = fields["error"]?.stringValue
        truncated = fields["truncated"]?.boolValue ?? false
        awaitingDelivery = fields["awaitingDelivery"]?.boolValue ?? false
        requestID = fields["requestId"]?.stringValue ?? id
    }
}

@MainActor
@Observable
final class BackgroundExecutions {
    nonisolated static let followUpEntryKind = "ox.background.followUp"
    nonisolated static let maxOutputBytes = 16 * 1_024
    nonisolated static let maxRunSeconds: TimeInterval = 30 * 60

    private(set) var jobs: [BackgroundJob] = []
    @ObservationIgnored private(set) var runs: [StepID: [Invocation]] = [:]
    @ObservationIgnored private var delivered: Set<String> = []
    @ObservationIgnored private unowned let conversation: Conversation
    @ObservationIgnored private var refreshing: Task<Void, Never>?
    @ObservationIgnored private var refreshAgain = false

    init(conversation: Conversation) {
        self.conversation = conversation
    }

    var activeJobs: [BackgroundJob] { jobs.filter { !$0.status.isTerminal } }
    var pendingDeliveries: [BackgroundJob] { jobs.filter { $0.awaitingDelivery && !delivered.contains($0.requestID) }.sorted { ($0.endedAt ?? .distantPast) < ($1.endedAt ?? .distantPast) } }

    func begin() -> StepID {
        let id = StepID()
        runs[id] = []
        return id
    }

    func end(_ id: StepID) -> [Invocation] {
        runs.removeValue(forKey: id) ?? []
    }

    func record(_ invocation: Invocation, in id: StepID) {
        runs[id]?.append(invocation)
    }

    func resolve(_ invocationID: UUID, outcome: Invocation.Outcome) -> Bool {
        for (id, invocations) in runs {
            guard let index = invocations.firstIndex(where: { $0.id == invocationID }) else { continue }
            runs[id]?[index].outcome = outcome
            return true
        }
        return false
    }

    struct Scheduled {
        let jobID: String
        let runAt: Date
        let repeatSchedule: String?
        let until: Date?

        var confirmation: String {
            let time = { (date: Date) in date.formatted(Date.ISO8601FormatStyle(timeZoneSeparator: .colon, timeZone: .current).year().month().day().time(includingFractionalSeconds: false).timeZone(separator: .colon)) }
            var text = "Background execution \(jobID) scheduled"
            if let repeatSchedule {
                text += " (cron \"\(repeatSchedule)\", next \(time(runAt))\(until.map { ", until \(time($0))" } ?? ""))."
            } else {
                text += " for \(time(runAt))."
            }
            return text + " Runs that return nothing stay quiet; other outcomes arrive in a later turn of this conversation. Do not wait or poll."
        }
    }

    func schedule(purpose: String, source: String, schedule: String) async throws -> Scheduled {
        let route = try await conversation.backgroundRoute()
        let result = try await route.session.runtime.command(.object(["action": .string("backgroundSchedule"), "conversationID": .int(route.conversationID),
            "purpose": .string(purpose), "source": .string(source), "schedule": .string(schedule)]))
        guard let fields = result.objectValue, let jobID = fields["jobId"]?.stringValue, let runAt = fields["runAt"]?.doubleValue else {
            throw RuntimeError.bridge("Background execution was not scheduled")
        }
        let scheduled = Scheduled(jobID: jobID, runAt: Date(timeIntervalSince1970: runAt / 1_000), repeatSchedule: fields["repeat"]?.stringValue,
            until: fields["until"]?.doubleValue.map { Date(timeIntervalSince1970: $0 / 1_000) })
        Log.session.info("BackgroundExecutions.schedule conversation=\(conversation.id) job=\(jobID) repeat=\(scheduled.repeatSchedule ?? "none") runAt=\(runAt)")
        refresh()
        return scheduled
    }

    func markDelivered(_ jobID: String) {
        guard let job = jobs.first(where: { $0.id == jobID }) else { return }
        delivered.insert(job.requestID)
    }

    func followUpText(_ jobID: String) async throws -> String {
        let route = try await conversation.backgroundRoute()
        let result = try await route.session.runtime.command(.object(["action": .string("backgroundFollowUp"),
            "conversationID": .int(route.conversationID), "jobId": .string(jobID)]))
        guard let content = result.objectValue?["content"]?.stringValue else { throw RuntimeError.bridge("Background follow-up is unavailable") }
        return content
    }

    func acknowledge(_ jobID: String) async {
        do {
            let route = try await conversation.backgroundRoute()
            _ = try await route.session.runtime.command(.object(["action": .string("backgroundAcknowledge"),
                "conversationID": .int(route.conversationID), "jobId": .string(jobID)]))
            Log.session.info("BackgroundExecutions.acknowledge conversation=\(conversation.id) job=\(jobID)")
        } catch {
            Log.session.error("BackgroundExecutions.acknowledge failed conversation=\(conversation.id) job=\(jobID)", error: error)
        }
        refresh()
    }

    func cancel(_ job: BackgroundJob) {
        Task { @MainActor [weak self, conversation] in
            do {
                let route = try await conversation.backgroundRoute()
                let result = try await route.session.runtime.command(.object(["action": .string("backgroundCancel"),
                    "conversationID": .int(route.conversationID), "jobId": .string(job.id)]))
                Log.session.info("BackgroundExecutions.cancel conversation=\(conversation.id) job=\(job.id) cancelled=\(result.objectValue?["cancelled"]?.boolValue ?? false)")
            } catch {
                Log.session.error("BackgroundExecutions.cancel failed conversation=\(conversation.id) job=\(job.id)", error: error)
            }
            self?.refresh()
        }
    }

    func refresh() {
        guard refreshing == nil else { refreshAgain = true; return }
        refreshing = Task { @MainActor [weak self] in
            repeat {
                guard let self else { return }
                refreshAgain = false
                await load()
            } while self?.refreshAgain == true
            self?.refreshing = nil
            self?.conversation.admitBackgroundFollowUps()
        }
    }

    private func load() async {
        guard !conversation.isTemporary else { return }
        do {
            let route = try await conversation.backgroundRoute()
            let result = try await route.session.runtime.command(.object(["action": .string("backgroundList"), "conversationID": .int(route.conversationID)]))
            let loaded = (result.objectValue?["jobs"]?.arrayValue ?? []).compactMap(BackgroundJob.init)
            if loaded != jobs { jobs = loaded }
        } catch {
            Log.session.error("BackgroundExecutions.refresh failed conversation=\(conversation.id)", error: error)
        }
    }
}

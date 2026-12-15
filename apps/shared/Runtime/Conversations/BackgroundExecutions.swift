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
    @ObservationIgnored private var delivered: Set<String> = []
    @ObservationIgnored private unowned let conversation: Conversation
    @ObservationIgnored private var refreshing: Task<Void, Never>?
    @ObservationIgnored private var refreshAgain = false

    init(conversation: Conversation) {
        self.conversation = conversation
    }

    var activeJobs: [BackgroundJob] { jobs.filter { !$0.status.isTerminal } }
    var pendingDeliveries: [BackgroundJob] { jobs.filter { $0.awaitingDelivery && !delivered.contains($0.requestID) }.sorted { ($0.endedAt ?? .distantPast) < ($1.endedAt ?? .distantPast) } }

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

@MainActor
final class BackgroundExecutionBridge: OxFunctionBridge {
    private unowned let owner: Conversation
    let jobID: String
    private var fetches = 0
    private var fetchedBytes = 0

    init(owner: Conversation, jobID: String) {
        self.owner = owner
        self.jobID = jobID
    }

    private func unavailable(_ name: String) -> OxFunctionError {
        OxFunctionError(code: "permission_denied", message: "\(name) is unavailable in background executions.",
            recovery: "Background runs may compute, fetch public resources, and use this conversation's working folder. Report the result and let the conversation take any other step.")
    }

    private func policy(_ action: String) throws {
        switch owner.serviceManager.actionPolicy(for: action) {
        case .allow: return
        case .block: throw OxFunctionError(code: "permission_denied", message: "\(action): the user blocked this Action in Settings.", recovery: "Do not bypass the policy.")
        case .ask: throw OxFunctionError(code: "permission_denied", message: "\(action) needs approval, which background executions cannot request.", recovery: "Run this step in the conversation instead, where the user can approve it.")
        }
    }

    func searchWeb(arguments: JSONValue, purpose: String) async throws -> JSONValue? { throw unavailable("ox.web.search") }

    func fetchWeb(url: String, options: JSONValue?, purpose: String) async throws -> JSONValue? {
        try policy(Actions.webFetch)
        guard fetches < WebExecutionLimits.maxFetches else { throw RuntimeError.bridge("ox.web.fetch: one background execution may fetch at most eight resources") }
        fetches += 1
        let (value, bytes) = try await owner.backgroundFetch(url: url, options: options, fetchedBytes: fetchedBytes)
        fetchedBytes += bytes
        return value
    }

    func fileSystemOperation(name: String, arguments: JSONValue) async throws -> JSONValue? {
        let actions = ["stat": Actions.fsStat, "list": Actions.fsList, "read": Actions.fsRead, "write": Actions.fsWrite, "edit": Actions.fsEdit,
                       "mkdir": Actions.fsMkdir, "glob": Actions.fsGlob, "grep": Actions.fsGrep]
        guard let action = actions[name] else { throw unavailable("ox.fs.\(name)") }
        try policy(action)
        return try await owner.backgroundFileOperation(name: name, arguments: arguments)
    }

    func reportProgress(message: String, purpose: String) async throws -> JSONValue? { throw unavailable("ox.user.progress") }
    func followUser(intents: JSONValue, purpose: String) async throws -> JSONValue? { throw unavailable("ox.user.follow") }
    func chooseUser(body: String, options: [String], purpose: String) async throws -> JSONValue? { throw unavailable("ox.user.choose") }
    func inputUser(body: String, fields: JSONValue, link: JSONValue?, purpose: String) async throws -> JSONValue? { throw unavailable("ox.user.input") }
    func deleteConversation(id: String, purpose: String) async throws -> JSONValue? { throw unavailable("ox.conversation.delete") }
    func startChildConversation(options: JSONValue, purpose: String) async throws -> JSONValue? { throw unavailable("ox.conversation.start") }
    func sendChildConversation(id: String, text: String, purpose: String) async throws -> JSONValue? { throw unavailable("ox.conversation.send") }
    func waitChildConversation(id: String, timeoutSeconds: Int?, purpose: String) async throws -> JSONValue? { throw unavailable("ox.conversation.wait") }
    func searchConversations(arguments: JSONValue, purpose: String) async throws -> JSONValue? { throw unavailable("ox.conversation.search") }
    func stopChildConversation(id: String, purpose: String) async throws -> JSONValue? { throw unavailable("ox.conversation.stop") }
    func listChildConversations(purpose: String) async throws -> JSONValue? { throw unavailable("ox.conversation.children") }
    func providerOperation(name: String, arguments: JSONValue, purpose: String) async throws -> JSONValue? { throw unavailable("ox.provider.\(name)") }
    func secretOperation(name: String, arguments: JSONValue, purpose: String) async throws -> JSONValue? { throw unavailable("ox.secret.\(name)") }
    func appModel(purpose: String) async throws -> JSONValue? { throw unavailable("ox.conversation.model") }
    func setAppModel(options: JSONValue, purpose: String) async throws -> JSONValue? { throw unavailable("ox.conversation.setModel") }
    func renameConversation(title: String, purpose: String) async throws -> JSONValue? { throw unavailable("ox.conversation.rename") }
    func invokeAction(name: String, args: JSONValue?, session: JSONValue?, pageURL: String?, frameID: String?, purpose: String) async throws -> JSONValue? { throw unavailable(name) }
    func browserOperation(action: String, arguments: JSONValue, purpose: String) async throws -> JSONValue? { throw unavailable("ox.web.browser.\(action)") }
    func analyzeVision(filename: String, purpose: String) async throws -> JSONValue? { throw unavailable("ox.vision.analyze") }
    func findServices(query: String, purpose: String) async throws -> JSONValue? { throw unavailable("ox.service.find") }
    func attachService(domain: String, purpose: String) async throws -> JSONValue? { throw unavailable("ox.service.attach") }
    func detachService(domain: String, purpose: String) async throws -> JSONValue? { throw unavailable("ox.service.detach") }
    func listAttachedServices(purpose: String) async throws -> JSONValue? { throw unavailable("ox.service.listAttached") }
    func listServices(kind: String?, purpose: String) async throws -> JSONValue? { throw unavailable("ox.service.list") }
    func inspectService(domain: String, cursor: String?, purpose: String) async throws -> JSONValue? { throw unavailable("ox.service.inspect") }
    func validateService(domain: String, purpose: String) async throws -> JSONValue? { throw unavailable("ox.service.validate") }
    func createService(kind: String, domain: String, name: String, endpoint: String?, transport: String?, faviconURL: JSONValue?, purpose: String) async throws -> JSONValue? { throw unavailable("ox.service.create") }
    func updateService(domain: String, fields: [String: JSONValue], purpose: String) async throws -> JSONValue? { throw unavailable("ox.service.update") }
    func deleteService(domain: String, purpose: String) async throws -> JSONValue? { throw unavailable("ox.service.delete") }
    func appRepositories(purpose: String) async throws -> JSONValue? { throw unavailable("ox.repository.list") }
    func connectRepository(origin: String, commit: String?, token: String?, purpose: String) async throws -> JSONValue? { throw unavailable("ox.repository.connect") }
    func repositoryConflicts(service: String?, compare: Bool, purpose: String) async throws -> JSONValue? { throw unavailable("ox.repository.conflicts") }
    func resolveRepositoryConflict(service: String, repository: String, purpose: String) async throws -> JSONValue? { throw unavailable("ox.repository.resolve") }
    func syncRepository(repository: String, purpose: String) async throws -> JSONValue? { throw unavailable("ox.repository.sync") }
    func enableRepository(repository: String, enabled: Bool, purpose: String) async throws -> JSONValue? { throw unavailable("ox.repository.enable") }
    func enableService(_ service: String, repository: String, enabled: Bool, purpose: String) async throws -> JSONValue? { throw unavailable("ox.repository.enable") }
    func disconnectRepository(repository: String, purpose: String) async throws -> JSONValue? { throw unavailable("ox.repository.disconnect") }
    func exportRepository(name: String, services: [String], skills: [String], purpose: String) async throws -> JSONValue? { throw unavailable("ox.repository.export") }
    func loginService(domain: String, pageID: String?, account: String?, purpose: String) async throws -> JSONValue? { throw unavailable("ox.service.login") }
    func shareSkill(name: String, purpose: String) async throws -> JSONValue? { throw unavailable("ox.skill.share") }
}

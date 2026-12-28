import Foundation

nonisolated enum RemoteAgentError: LocalizedError {
    case remote(String, code: Int?)
    case disconnected(String)
    case timedOut(String)
    case invalidResponse(String)

    static let missingRepositoryCode = -32003

    var isMissingRepository: Bool {
        if case .remote(_, Self.missingRepositoryCode) = self { true } else { false }
    }

    var errorDescription: String? {
        switch self {
        case .remote(let message, _): message
        case .disconnected(let reason): "The agent disconnected: \(reason)"
        case .timedOut(let method): "The agent did not answer \(method) in time"
        case .invalidResponse(let method): "The agent returned an invalid \(method) response"
        }
    }
}

nonisolated struct RemoteAgentSelection: Equatable, Sendable {
    let model: AgentModelReference?
    let thinking: String?
}

nonisolated enum RemoteAgentInbound: Sendable {
    case event(JSONValue, seq: Int?)
    case prompt(JSONValue)
    case changed(JSONValue)
    case disconnected(String)
}

@MainActor
final class RemoteAgentClient {
    typealias ToolHandler = @MainActor (JSONValue) async -> JSONValue
    private typealias Request = (method: String, continuation: CheckedContinuation<JSONValue, Error>, timer: Task<Void, Never>)
    private static let quiet: Duration = .seconds(2)
    private static let answer: Duration = .seconds(3)
    private static let urgentRetryCeiling: Duration = .seconds(2)
    private static let stopRetryCeiling: Duration = .seconds(30)
    static let retryInterval: Duration = .seconds(2)
    static let connectTimeout: Duration = .seconds(20)
    static let checkTimeout: Duration = .seconds(2)
    static let serverIdleTimeout: Duration = .seconds(30)

    private enum Link {
        case idle
        case connecting(URLSessionWebSocketTask, startedAt: ContinuousClock.Instant)
        case waiting(Task<Void, Never>)
        case open(URLSessionWebSocketTask, heardAt: ContinuousClock.Instant, answerBy: ContinuousClock.Instant?)

        var task: URLSessionWebSocketTask? {
            switch self {
            case .idle, .waiting: nil
            case .connecting(let task, _), .open(let task, _, _): task
            }
        }
    }

    private enum Suspicion {
        case none
        case raised(ContinuousClock.Instant)
        case mistaken
    }

    let endpoint: URL
    private let session: URLSession
    private var link = Link.idle
    private var failures = 0
    private var suspicion = Suspicion.none
    private var roundTrip: Duration?
    private var watchdog: Task<Void, Never>?
    private var nextRequestID = 0
    private var pending: [Int: Request] = [:]
    private var waiters: [UUID: @Sendable (sending Void) -> Void] = [:]
    private var listeners: [String: [UUID: @Sendable (RemoteAgentInbound) -> Void]] = [:]
    private var toolHandlers: [String: ToolHandler] = [:]
    private var toolTasks: [String: [String: Task<JSONValue, Never>]] = [:]
    private var opened: [String: Int] = [:]
    private var applied: [String: RemoteAgentSelection] = [:]
    private var pendingStops: [String: String] = [:]
    var keepAlive: @MainActor () -> Bool = { false }
    var onConnect: (@MainActor () -> Void)?
    var onDisconnect: (@MainActor (String) -> Void)?

    init(endpoint: URL) {
        self.endpoint = endpoint
        let events = RemoteAgentSocketEvents()
        session = URLSession(configuration: .ephemeral, delegate: events, delegateQueue: nil)
        events.opened = { [weak self] task in Task { @MainActor [weak self] in self?.opened(task) } }
        events.closed = { [weak self] task, code in
            Task { @MainActor [weak self] in self?.disconnect(task, reason: "The agent closed the connection (code \(code))") }
        }
    }

    deinit {
        session.invalidateAndCancel()
    }

    var isConnected: Bool { if case .open = link { true } else { false } }

    private var isUrgent: Bool { !waiters.isEmpty || listeners.values.contains { !$0.isEmpty } }

    private var isAwaited: Bool { isUrgent || !pending.isEmpty }

    private var hasUndeliveredStop: Bool { !pendingStops.isEmpty }

    private var isLenient: Bool { if case .mistaken = suspicion { true } else { false } }

    private var answerWindow: Duration { isLenient ? Self.serverIdleTimeout : Self.answer }

    private var retryDelay: Duration {
        guard failures > 0 else { return .zero }
        return min(.milliseconds(250) * (1 << min(failures - 1, 7)), isUrgent ? Self.urgentRetryCeiling : Self.stopRetryCeiling) * Double.random(in: 0.8...1.2)
    }

    private var deadline: ContinuousClock.Instant? {
        switch link {
        case .connecting(_, let startedAt): startedAt + Self.connectTimeout
        case .open(_, _, let answerBy?): answerBy
        case .open(_, let heardAt, nil) where isAwaited: heardAt + Self.quiet
        case .idle, .waiting, .open: nil
        }
    }

    func kick(reason: String) {
        let now = ContinuousClock.now
        switch link {
        case .idle:
            guard keepAlive() else { return }
            _ = connectedSocket()
        case .waiting:
            _ = connectedSocket()
        case .connecting:
            break
        case .open(let task, let heardAt, let answerBy):
            let deadline = now + (isLenient ? answerWindow : Self.checkTimeout)
            link = .open(task, heardAt: heardAt, answerBy: min(answerBy ?? deadline, deadline))
            ping(task)
            arm()
        }
        Log.agent.info("RemoteAgent.kick endpoint=\(endpoint.absoluteString) reason=\(reason)")
    }

    func drop(reason: String) {
        guard let task = link.task else { return }
        disconnect(task, reason: reason)
    }

    func waitUntilOpen() async {
        guard !isConnected else { return }
        let token = UUID()
        await withTaskCancellationHandler {
            await withOnceContinuation { resume in
                waiters[token] = resume
                if case .idle = link { _ = connectedSocket() }
            }
        } onCancel: {
            Task { @MainActor [weak self] in self?.waiters.removeValue(forKey: token)?(()) }
        }
    }

    func call(_ method: String, _ params: JSONValue = .object([:]), timeout: Duration = .seconds(120)) async throws -> JSONValue {
        let task = connectedSocket()
        nextRequestID += 1
        let id = nextRequestID
        let message: JSONValue = .object(["jsonrpc": .string("2.0"), "id": .int(id), "method": .string(method), "params": params])
        let data = try await message.encoded()
        let startedAt = ContinuousClock.now
        defer { Log.agent.info("RemoteAgent.call endpoint=\(self.endpoint.absoluteString) method=\(method) durationMs=\(TurnLatencyTrace.milliseconds(startedAt.duration(to: .now)))") }
        return try await withCheckedThrowingContinuation { continuation in
            let timer = Task { @MainActor [weak self] in
                try? await Task.sleep(for: timeout)
                guard !Task.isCancelled, let self, fail(id, RemoteAgentError.timedOut(method)) else { return }
                kick(reason: "timeout")
            }
            pending[id] = (method, continuation, timer)
            arm()
            Task { @MainActor [weak self] in
                do { try await task.send(.data(data)) } catch {
                    let reason = error.localizedDescription
                    self?.disconnect(task, reason: reason)
                    self?.fail(id, RemoteAgentError.disconnected(reason))
                }
            }
        }
    }

    func inbound(for conversationID: String) -> AsyncStream<RemoteAgentInbound> {
        let token = UUID()
        let (stream, continuation) = AsyncStream<RemoteAgentInbound>.makeStream()
        listeners[conversationID, default: [:]][token] = { continuation.yield($0) }
        arm()
        continuation.onTermination = { [weak self] _ in
            Task { @MainActor [weak self] in self?.listeners[conversationID]?[token] = nil }
        }
        return stream
    }

    func setToolHandler(_ handler: ToolHandler?, for conversationID: String) {
        toolHandlers[conversationID] = handler
        guard handler == nil, let tasks = toolTasks.removeValue(forKey: conversationID) else { return }
        Log.agent.info("RemoteAgent.tools cancel conversation=\(conversationID) count=\(tasks.count)")
        for task in tasks.values { task.cancel() }
    }

    func stop(_ conversationID: String) async {
        pendingStops[conversationID] = UUID().uuidString
        await deliverStop(conversationID)
    }

    func deliverStop(_ conversationID: String) async {
        guard let stopID = pendingStops[conversationID] else { return }
        do {
            _ = try await call("conversations.stop", .object(["id": .string(conversationID), "stopId": .string(stopID)]), timeout: .seconds(15))
            settleStop(stopID, for: conversationID)
            Log.agent.info("RemoteAgent.stop delivered endpoint=\(endpoint.absoluteString) conversation=\(conversationID)")
        } catch RemoteAgentError.remote(let message, let code) {
            settleStop(stopID, for: conversationID)
            Log.agent.warning("RemoteAgent.stop rejected endpoint=\(endpoint.absoluteString) conversation=\(conversationID) code=\(code ?? 0) reason=\(LogPrivacy.text(message, limit: 200))")
        } catch {
            Log.agent.warning("RemoteAgent.stop pending endpoint=\(endpoint.absoluteString) conversation=\(conversationID)", error: error)
        }
    }

    func hasPendingStop(_ conversationID: String) -> Bool { pendingStops[conversationID] != nil }

    private func settleStop(_ stopID: String, for conversationID: String) {
        if pendingStops[conversationID] == stopID { pendingStops[conversationID] = nil }
    }

    func isOpen(_ conversationID: String) -> Bool { opened[conversationID] != nil }

    func latestSeq(_ conversationID: String) -> Int? { opened[conversationID] }

    func runningToolCalls(_ conversationID: String) -> JSONValue {
        .array((toolTasks[conversationID]?.keys).map { $0.map(JSONValue.string) } ?? [])
    }

    func appliedSelection(_ conversationID: String) -> RemoteAgentSelection? { applied[conversationID] }

    func markApplied(_ selection: RemoteAgentSelection?, for conversationID: String) { applied[conversationID] = selection }

    func markOpen(_ conversationID: String, seq: Int) { opened[conversationID] = max(opened[conversationID] ?? 0, seq) }

    private func connectedSocket() -> URLSessionWebSocketTask {
        if let task = link.task { return task }
        if case .waiting(let retry) = link { retry.cancel() }
        let task = session.webSocketTask(with: endpoint)
        task.maximumMessageSize = 64 * 1024 * 1024
        link = .connecting(task, startedAt: .now)
        task.resume()
        Log.agent.info("RemoteAgent.connect endpoint=\(endpoint.absoluteString) failures=\(failures)")
        receive(on: task)
        arm()
        return task
    }

    private func scheduleRetry() {
        if case .waiting(let retry) = link { retry.cancel() }
        guard isUrgent || hasUndeliveredStop else {
            link = .idle
            Log.agent.info("RemoteAgent.rest endpoint=\(endpoint.absoluteString)")
            return
        }
        let delay = retryDelay
        Log.agent.info("RemoteAgent.retry endpoint=\(endpoint.absoluteString) failures=\(failures) delayMs=\(TurnLatencyTrace.milliseconds(delay))")
        link = .waiting(Task { @MainActor [weak self] in
            try? await Task.sleep(for: delay)
            guard !Task.isCancelled, let self, case .waiting = link else { return }
            _ = connectedSocket()
        })
    }

    private func opened(_ task: URLSessionWebSocketTask) {
        guard case .connecting(let current, _) = link, current === task else { return }
        link = .open(task, heardAt: .now, answerBy: nil)
        if case .raised(let at) = suspicion { suspicion = ContinuousClock.now - at < Self.checkTimeout ? .mistaken : .none }
        Log.agent.info("RemoteAgent.open endpoint=\(endpoint.absoluteString) lenient=\(isLenient)")
        arm()
        let waiting = waiters
        waiters.removeAll()
        for resume in waiting.values { resume(()) }
        onConnect?()
        for conversationID in pendingStops.keys { Task { await deliverStop(conversationID) } }
    }

    private func heard(_ task: URLSessionWebSocketTask) {
        if case .connecting(let current, _) = link, current === task { opened(task) }
        guard case .open(let current, _, _) = link, current === task else { return }
        link = .open(task, heardAt: .now, answerBy: nil)
    }

    private func arm() {
        watchdog?.cancel()
        guard let deadline else {
            watchdog = nil
            return
        }
        watchdog = Task { @MainActor [weak self] in
            try? await Task.sleep(until: deadline, clock: .continuous)
            guard !Task.isCancelled else { return }
            self?.expire()
        }
    }

    private func expire() {
        let now = ContinuousClock.now
        switch link {
        case .connecting(let task, let startedAt) where now - startedAt >= Self.connectTimeout:
            disconnect(task, reason: "The agent didn't answer the connection")
        case .open(let task, _, let answerBy?) where now >= answerBy:
            suspicion = .raised(now)
            disconnect(task, reason: "The agent stopped answering")
        case .open(let task, let heardAt, nil) where isAwaited && now - heardAt >= Self.quiet:
            link = .open(task, heardAt: heardAt, answerBy: now + answerWindow)
            ping(task)
        case .idle, .waiting, .connecting, .open:
            break
        }
        arm()
    }

    private func ping(_ task: URLSessionWebSocketTask) {
        let sentAt = ContinuousClock.now
        task.sendPing { [weak self] error in
            Task { @MainActor [weak self] in
                guard let self else { return }
                if let error {
                    disconnect(task, reason: error.localizedDescription)
                } else {
                    let elapsed = ContinuousClock.now - sentAt
                    roundTrip = elapsed
                    if isLenient, elapsed < Self.answer {
                        suspicion = .none
                        Log.agent.info("RemoteAgent.strict endpoint=\(endpoint.absoluteString) rttMs=\(TurnLatencyTrace.milliseconds(elapsed))")
                    }
                    heard(task)
                    arm()
                }
            }
        }
    }

    private func receive(on task: URLSessionWebSocketTask) {
        Task { @MainActor [weak self] in
            while true {
                do {
                    let message = try await task.receive()
                    self?.heard(task)
                    let data: Data = switch message {
                    case .data(let value): value
                    case .string(let value): Data(value.utf8)
                    @unknown default: Data()
                    }
                    let value = try await JSONValue.decode(data)
                    guard let self else { return }
                    handle(value, from: task)
                } catch {
                    self?.disconnect(task, reason: error.localizedDescription)
                    return
                }
            }
        }
    }

    private func handle(_ value: JSONValue, from task: URLSessionWebSocketTask) {
        guard let fields = value.objectValue else { return }
        if link.task === task { failures = 0 }
        if let method = fields["method"]?.stringValue {
            let params = fields["params"] ?? .null
            if let id = fields["id"] { answer(id, method: method, params: params, on: task) } else { route(method, params) }
            return
        }
        guard let id = fields["id"]?.intValue, let entry = settle(id) else { return }
        if let error = fields["error"]?.objectValue {
            entry.continuation.resume(throwing: RemoteAgentError.remote(error["message"]?.stringValue ?? "\(entry.method) failed", code: error["code"]?.intValue))
        } else {
            entry.continuation.resume(returning: fields["result"] ?? .null)
        }
    }

    private func route(_ method: String, _ params: JSONValue) {
        guard let conversationID = params.objectValue?["id"]?.stringValue else { return }
        let inbound: RemoteAgentInbound
        switch method {
        case "conversations.event":
            let seq = params.objectValue?["seq"]?.intValue
            if let seq, let latest = opened[conversationID] { opened[conversationID] = max(latest, seq) }
            inbound = .event(params.objectValue?["event"] ?? .null, seq: seq)
        case "conversations.prompt": inbound = .prompt(params)
        case "conversations.changed":
            if params.objectValue?["state"]?.stringValue == "exited" {
                opened[conversationID] = nil
                applied[conversationID] = nil
            }
            inbound = .changed(params)
        default: return
        }
        for listener in (listeners[conversationID] ?? [:]).values { listener(inbound) }
    }

    private func answer(_ id: JSONValue, method: String, params: JSONValue, on task: URLSessionWebSocketTask) {
        Task { @MainActor [weak self] in
            let response: JSONValue
            if method == "tools.call", let conversationID = params.objectValue?["id"]?.stringValue,
               let handler = self?.toolHandlers[conversationID] {
                let callID = id.stringValue ?? UUID().uuidString
                let result = await self?.runTool(handler, params: params, conversationID: conversationID, callID: callID) ?? .null
                response = .object(["jsonrpc": .string("2.0"), "id": id, "result": result])
            } else {
                Log.agent.warning("RemoteAgent.request rejected method=\(method)")
                response = .object(["jsonrpc": .string("2.0"), "id": id, "error": .object([
                    "code": .int(-32601), "message": .string("Ox conversation is not running"),
                ])])
            }
            guard let self else { return }
            let socket = connectedSocket()
            do { try await socket.send(.data(try await response.encoded())) }
            catch { Log.agent.error("RemoteAgent.request reply failed method=\(method) reconnected=\(socket !== task)", error: error) }
        }
    }

    private func runTool(_ handler: @escaping ToolHandler, params: JSONValue, conversationID: String, callID: String) async -> JSONValue {
        let task = Task { await handler(params) }
        toolTasks[conversationID, default: [:]][callID] = task
        defer { toolTasks[conversationID]?[callID] = nil }
        return await task.value
    }

    private func settle(_ id: Int) -> Request? {
        guard let entry = pending.removeValue(forKey: id) else { return nil }
        entry.timer.cancel()
        return entry
    }

    @discardableResult
    private func fail(_ id: Int, _ error: Error) -> Bool {
        guard let entry = settle(id) else { return false }
        entry.continuation.resume(throwing: error)
        return true
    }

    private func disconnect(_ task: URLSessionWebSocketTask, reason: String) {
        guard link.task === task else { return }
        task.cancel(with: .goingAway, reason: nil)
        opened.removeAll()
        applied.removeAll()
        let quiet: Duration? = if case .open(_, let heardAt, _) = link { ContinuousClock.now - heardAt } else { nil }
        Log.agent.warning("RemoteAgent.disconnect endpoint=\(endpoint.absoluteString) reason=\(LogPrivacy.text(reason, limit: 200)) opened=\(quiet != nil) quietMs=\(quiet.map(TurnLatencyTrace.milliseconds) ?? -1) rttMs=\(roundTrip.map(TurnLatencyTrace.milliseconds) ?? -1) urgent=\(isUrgent) lenient=\(isLenient)")
        roundTrip = nil
        link = .idle
        scheduleRetry()
        arm()
        failures += 1
        let failed = pending
        pending.removeAll()
        for entry in failed.values {
            entry.timer.cancel()
            entry.continuation.resume(throwing: RemoteAgentError.disconnected(reason))
        }
        onDisconnect?(reason)
        for listener in listeners.values.flatMap(\.values) { listener(.disconnected(reason)) }
    }
}

private final class RemoteAgentSocketEvents: NSObject, URLSessionWebSocketDelegate, @unchecked Sendable {
    var opened: (@Sendable (URLSessionWebSocketTask) -> Void)?
    var closed: (@Sendable (URLSessionWebSocketTask, Int) -> Void)?

    func urlSession(_ session: URLSession, webSocketTask: URLSessionWebSocketTask, didOpenWithProtocol protocol: String?) {
        opened?(webSocketTask)
    }

    func urlSession(_ session: URLSession, webSocketTask: URLSessionWebSocketTask, didCloseWith closeCode: URLSessionWebSocketTask.CloseCode, reason: Data?) {
        closed?(webSocketTask, closeCode.rawValue)
    }
}

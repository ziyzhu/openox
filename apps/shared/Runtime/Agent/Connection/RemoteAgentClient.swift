import Foundation

nonisolated enum RemoteAgentError: LocalizedError {
    case remote(String)
    case disconnected(String)
    case timedOut(String)
    case invalidResponse(String)

    var errorDescription: String? {
        switch self {
        case .remote(let message): message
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
    static let retryInterval: Duration = .seconds(2)
    static let connectTimeout: Duration = .seconds(10)
    static let quietInterval: Duration = .seconds(5)
    static let answerTimeout: Duration = .seconds(10)
    static let checkTimeout: Duration = .seconds(4)

    private enum Link {
        case idle
        case connecting(URLSessionWebSocketTask, deadline: ContinuousClock.Instant)
        case open(URLSessionWebSocketTask, heardAt: ContinuousClock.Instant, answerBy: ContinuousClock.Instant?)

        var task: URLSessionWebSocketTask? {
            switch self {
            case .idle: nil
            case .connecting(let task, _), .open(let task, _, _): task
            }
        }
    }

    let endpoint: URL
    private let session: URLSession
    private var link = Link.idle
    private var watchdog: Task<Void, Never>?
    private var nextRequestID = 0
    private var pending: [Int: (method: String, continuation: CheckedContinuation<JSONValue, Error>)] = [:]
    private var listeners: [String: [UUID: @Sendable (RemoteAgentInbound) -> Void]] = [:]
    private var toolHandlers: [String: ToolHandler] = [:]
    private var toolTasks: [String: [String: Task<JSONValue, Never>]] = [:]
    private var opened: Set<String> = []
    private var applied: [String: RemoteAgentSelection] = [:]
    private var pendingStops: Set<String> = []
    var onConnect: (@MainActor () -> Void)?
    var onDisconnect: (@MainActor (String) -> Void)?

    init(endpoint: URL) {
        self.endpoint = endpoint
        let events = RemoteAgentSocketEvents()
        session = URLSession(configuration: .ephemeral, delegate: events, delegateQueue: nil)
        events.opened = { [weak self] task in Task { @MainActor [weak self] in self?.opened(task) } }
    }

    deinit {
        session.invalidateAndCancel()
    }

    func check(reason: String) {
        guard case .open(let task, let heardAt, let answerBy) = link else { return }
        let deadline = ContinuousClock.now + Self.checkTimeout
        link = .open(task, heardAt: heardAt, answerBy: min(answerBy ?? deadline, deadline))
        Log.agent.info("RemoteAgent.check endpoint=\(endpoint.absoluteString) reason=\(reason)")
        ping(task)
    }

    func drop(reason: String) {
        guard let task = link.task else { return }
        disconnect(task, reason: reason)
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
            pending[id] = (method, continuation)
            Task { @MainActor [weak self] in
                do { try await task.send(.data(data)) } catch {
                    let reason = error.localizedDescription
                    self?.disconnect(task, reason: reason)
                    self?.fail(id, RemoteAgentError.disconnected(reason))
                }
            }
            Task { @MainActor [weak self] in
                try? await Task.sleep(for: timeout)
                self?.fail(id, RemoteAgentError.timedOut(method))
            }
        }
    }

    func inbound(for conversationID: String) -> AsyncStream<RemoteAgentInbound> {
        let token = UUID()
        let (stream, continuation) = AsyncStream<RemoteAgentInbound>.makeStream()
        listeners[conversationID, default: [:]][token] = { continuation.yield($0) }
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
        pendingStops.insert(conversationID)
        await deliverStop(conversationID)
    }

    func deliverStop(_ conversationID: String) async {
        guard pendingStops.contains(conversationID) else { return }
        do {
            _ = try await call("conversations.stop", .object(["id": .string(conversationID)]), timeout: .seconds(15))
            pendingStops.remove(conversationID)
            Log.agent.info("RemoteAgent.stop delivered endpoint=\(endpoint.absoluteString) conversation=\(conversationID)")
        } catch {
            Log.agent.warning("RemoteAgent.stop pending endpoint=\(endpoint.absoluteString) conversation=\(conversationID) error=\(LogPrivacy.text(error.localizedDescription, limit: 200))")
        }
    }

    func isOpen(_ conversationID: String) -> Bool { opened.contains(conversationID) }

    func runningToolCalls(_ conversationID: String) -> JSONValue {
        .array((toolTasks[conversationID]?.keys).map { $0.map(JSONValue.string) } ?? [])
    }

    func appliedSelection(_ conversationID: String) -> RemoteAgentSelection? { applied[conversationID] }

    func markApplied(_ selection: RemoteAgentSelection?, for conversationID: String) { applied[conversationID] = selection }

    func markOpen(_ conversationID: String) { opened.insert(conversationID) }

    private func connectedSocket() -> URLSessionWebSocketTask {
        if let task = link.task { return task }
        let task = session.webSocketTask(with: endpoint)
        task.maximumMessageSize = 64 * 1024 * 1024
        link = .connecting(task, deadline: .now + Self.connectTimeout)
        task.resume()
        Log.agent.info("RemoteAgent.connect endpoint=\(endpoint.absoluteString)")
        receive(on: task)
        watch()
        return task
    }

    private func opened(_ task: URLSessionWebSocketTask) {
        guard case .connecting(let current, _) = link, current === task else { return }
        link = .open(task, heardAt: .now, answerBy: nil)
        Log.agent.info("RemoteAgent.open endpoint=\(endpoint.absoluteString)")
        onConnect?()
        for conversationID in pendingStops { Task { await deliverStop(conversationID) } }
    }

    private func heard(_ task: URLSessionWebSocketTask) {
        if case .connecting(let current, _) = link, current === task { opened(task) }
        guard case .open(let current, _, _) = link, current === task else { return }
        link = .open(task, heardAt: .now, answerBy: nil)
    }

    private func watch() {
        guard watchdog == nil else { return }
        watchdog = Task { @MainActor [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(for: .seconds(1))
                guard let self else { return }
                let now = ContinuousClock.now
                switch link {
                case .idle:
                    watchdog = nil
                    return
                case .connecting(let task, let deadline) where now >= deadline:
                    disconnect(task, reason: "The agent didn't answer the connection")
                case .open(let task, _, let answerBy?) where now >= answerBy:
                    disconnect(task, reason: "The agent stopped answering")
                case .open(let task, let heardAt, nil) where now - heardAt >= Self.quietInterval:
                    link = .open(task, heardAt: heardAt, answerBy: now + Self.answerTimeout)
                    ping(task)
                default:
                    continue
                }
            }
        }
    }

    private func ping(_ task: URLSessionWebSocketTask) {
        task.sendPing { [weak self] error in
            Task { @MainActor [weak self] in
                guard let self else { return }
                if let error { disconnect(task, reason: error.localizedDescription) } else { heard(task) }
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
        if let method = fields["method"]?.stringValue {
            let params = fields["params"] ?? .null
            if let id = fields["id"] { answer(id, method: method, params: params, on: task) } else { route(method, params) }
            return
        }
        guard let id = fields["id"]?.intValue, let entry = pending.removeValue(forKey: id) else { return }
        if let error = fields["error"]?.objectValue {
            entry.continuation.resume(throwing: RemoteAgentError.remote(error["message"]?.stringValue ?? "\(entry.method) failed"))
        } else {
            entry.continuation.resume(returning: fields["result"] ?? .null)
        }
    }

    private func route(_ method: String, _ params: JSONValue) {
        guard let conversationID = params.objectValue?["id"]?.stringValue else { return }
        let inbound: RemoteAgentInbound
        switch method {
        case "conversations.event": inbound = .event(params.objectValue?["event"] ?? .null, seq: params.objectValue?["seq"]?.intValue)
        case "conversations.prompt": inbound = .prompt(params)
        case "conversations.changed":
            if params.objectValue?["state"]?.stringValue == "exited" {
                opened.remove(conversationID)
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
            catch { Log.agent.error("RemoteAgent.request reply failed method=\(method) reconnected=\(socket !== task) error=\(error.localizedDescription)") }
        }
    }

    private func runTool(_ handler: @escaping ToolHandler, params: JSONValue, conversationID: String, callID: String) async -> JSONValue {
        let task = Task { await handler(params) }
        toolTasks[conversationID, default: [:]][callID] = task
        defer { toolTasks[conversationID]?[callID] = nil }
        return await task.value
    }

    private func fail(_ id: Int, _ error: Error) {
        pending.removeValue(forKey: id)?.continuation.resume(throwing: error)
    }

    private func disconnect(_ task: URLSessionWebSocketTask, reason: String) {
        guard link.task === task else { return }
        link = .idle
        task.cancel(with: .goingAway, reason: nil)
        opened.removeAll()
        applied.removeAll()
        Log.agent.warning("RemoteAgent.disconnect endpoint=\(endpoint.absoluteString) reason=\(LogPrivacy.text(reason, limit: 200))")
        let failed = pending
        pending.removeAll()
        for entry in failed.values { entry.continuation.resume(throwing: RemoteAgentError.disconnected(reason)) }
        onDisconnect?(reason)
        for listener in listeners.values.flatMap(\.values) { listener(.disconnected(reason)) }
    }
}

private final class RemoteAgentSocketEvents: NSObject, URLSessionWebSocketDelegate, @unchecked Sendable {
    var opened: (@Sendable (URLSessionWebSocketTask) -> Void)?

    func urlSession(_ session: URLSession, webSocketTask: URLSessionWebSocketTask, didOpenWithProtocol protocol: String?) {
        opened?(webSocketTask)
    }
}

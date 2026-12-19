import Foundation
import os
import Synchronization

nonisolated enum LogContext {
    @TaskLocal static var turnID: UUID?
    @TaskLocal static var conversationID: String?
    @TaskLocal static var request: LogRequest?
    @TaskLocal static var latency: TurnLatencyTrace?

    static var correlation: LogCorrelation {
        LogCorrelation(
            launch: Logger.launchID,
            conversation: latency?.conversationID.uuidString ?? conversationID,
            submission: latency?.submissionID.uuidString,
            turn: (turnID ?? latency?.turnID)?.uuidString,
            request: request?.activeID
        )
    }
}

nonisolated final class LogRequest: Sendable {
    let id: String
    private let active = Atomic<Bool>(true)

    init(id: String) { self.id = id }

    var activeID: String? { active.load(ordering: .relaxed) ? id : nil }

    func finish() { active.store(false, ordering: .relaxed) }
}

nonisolated struct LogCorrelation: Codable, Sendable, Equatable {
    var launch: String?
    var conversation: String?
    var submission: String?
    var turn: String?
    var request: String?

    var description: String {
        [("conversation", conversation), ("submission", submission), ("turn", turn), ("request", request)]
            .compactMap { key, value in value.map { "\(key)=\($0)" } }
            .joined(separator: " ")
    }

    func matches(_ needle: String) -> Bool {
        [launch, conversation, submission, turn, request].contains { $0?.localizedCaseInsensitiveContains(needle) == true }
    }
}

nonisolated struct LogError: Codable, Sendable, Equatable {
    let type: String
    let domain: String
    let code: Int
    let message: String
    let detail: String?
    let underlying: [LogError]?

    init(_ error: any Error, depth: Int = 0) {
        let bridged = error as NSError
        let message = LogPrivacy.text(error.localizedDescription, limit: 300)
        let detail = LogPrivacy.text(String(describing: error), limit: 600)
        type = String(describing: Swift.type(of: error))
        domain = bridged.domain
        code = bridged.code
        self.message = message
        self.detail = detail == message ? nil : detail
        let chain = depth < 3 ? bridged.underlyingErrors.map { LogError($0, depth: depth + 1) } : []
        underlying = chain.isEmpty ? nil : chain
    }

    var summary: String {
        let head = "\(type) \(domain)#\(code) \"\(message)\""
        return ([head] + (underlying ?? []).map(\.summary)).joined(separator: " <- ")
    }
}

nonisolated final class TurnLatencyTrace: @unchecked Sendable {
    enum Milestone: String, Sendable {
        case submitted
        case posted
        case consumed
        case runStarted
        case agentConfigured
        case manifestsStarted
        case manifestsReady
        case promptReady
        case agentSubmitted
        case agentStarted
        case modelStarted
        case requestBodyReady
        case authReady
        case httpStarted
        case responseHeaders
        case firstToken
        case firstThinkingReceived
        case firstTextReceived
        case firstTextVisible
        case toolStarted
        case toolCompleted
        case modelCompleted
        case agentCompleted
        case completed

        var repeats: Bool {
            switch self {
            case .modelStarted, .requestBodyReady, .authReady, .httpStarted,
                 .responseHeaders, .firstToken, .firstThinkingReceived,
                 .firstTextReceived, .toolStarted, .toolCompleted, .modelCompleted:
                true
            case .submitted, .posted, .consumed, .runStarted, .agentConfigured,
                 .manifestsStarted, .manifestsReady, .promptReady, .agentSubmitted,
                 .agentStarted, .firstTextVisible, .agentCompleted, .completed:
                false
            }
        }
    }

    private struct Event: Sendable {
        let milestone: Milestone
        let label: String
        let elapsedMs: Int64
    }

    enum CallKind: String, Sendable {
        case tool, function
    }

    private struct Call: Sendable {
        let kind: CallKind
        let name: String
        let startedMs: Int64
    }

    private struct State: Sendable {
        var events: [Event] = []
        var counts: [Milestone: Int] = [:]
        var inputTokens = 0
        var cachedInputTokens = 0
        var cacheWriteInputTokens = 0
        var cacheWriteSamples = 0
        var outputTokens = 0
        var totalTokens = 0
        var usageSamples = 0
        var missingUsage = 0
        var compactionTurns = 0
        var browserResultBytes = 0
        var turnID: UUID?
        var calls: [String: Call] = [:]
        var callCounts: [CallKind: [String: Int]] = [:]
        var callFailures: [CallKind: Int] = [:]
        var callDurations: [CallKind: Int64] = [:]
        var toolIntervals: [ClosedRange<Int64>] = []
        var handoffs = 0
        var handoffMs: Int64 = 0
        var finished = false
    }

    let submissionID: UUID
    let conversationID: UUID
    let kind: String
    private let clock = ContinuousClock()
    private let startedAt: ContinuousClock.Instant
    private let state = Mutex(State())

    init(submissionID: UUID, conversationID: UUID, kind: String) {
        self.submissionID = submissionID
        self.conversationID = conversationID
        self.kind = kind
        startedAt = clock.now
        mark(.submitted)
    }

    var turnID: UUID? { state.withLock { $0.turnID } }

    func bindTurn(_ turnID: UUID?) {
        state.withLock { state in
            guard !state.finished else { return }
            state.turnID = turnID
        }
    }

    func mark(_ milestone: Milestone) {
        let elapsedMs = Self.milliseconds(startedAt.duration(to: clock.now))
        let event = state.withLock { state -> (Event, Event?)? in
            guard !state.finished else { return nil }
            let count = state.counts[milestone, default: 0] + 1
            guard milestone.repeats || count == 1 else { return nil }
            state.counts[milestone] = count
            let label = milestone.repeats ? "\(milestone.rawValue)[\(count)]" : milestone.rawValue
            let previous = state.events.last
            let event = Event(milestone: milestone, label: label, elapsedMs: elapsedMs)
            state.events.append(event)
            return (event, previous)
        }
        guard let (event, previous) = event else { return }
        Signpost.poi.emitEvent("Turn", "\(event.label, privacy: .public)")
        LogContext.$latency.withValue(self) {
            Log.perf.debug("AgentLatency.milestone name=\(event.label) elapsedMs=\(event.elapsedMs) previous=\(previous?.label ?? "none") segmentMs=\(previous.map { max(0, event.elapsedMs - $0.elapsedMs) } ?? 0)")
        }
    }

    func recordModelStarted(compaction: Bool) {
        state.withLock { state in
            guard !state.finished else { return }
            if compaction { state.compactionTurns += 1 }
        }
        mark(.modelStarted)
    }

    static func hasUsage(_ usage: Usage) -> Bool {
        usage.input > 0 || usage.output > 0 || usage.totalTokens > 0 || usage.cachedInput > 0 || (usage.cacheWriteInput ?? 0) > 0
    }

    static func usageDescription(_ usage: Usage?) -> String {
        guard let usage, hasUsage(usage) else {
            return "usageKnown=false tokens=n/a input=n/a cached=n/a cacheWrite=n/a output=n/a"
        }
        let total = usage.totalTokens > 0 ? usage.totalTokens : usage.input + usage.output
        return "usageKnown=true tokens=\(total) input=\(usage.input) cached=\(usage.cachedInput) cacheWrite=\(usage.cacheWriteInput.map(String.init) ?? "n/a") output=\(usage.output)"
    }

    func recordModelCompleted(_ usage: Usage?) {
        state.withLock { state in
            guard !state.finished else { return }
            guard let usage, Self.hasUsage(usage) else {
                state.missingUsage += 1
                return
            }
            state.usageSamples += 1
            state.inputTokens += usage.input
            state.cachedInputTokens += usage.cachedInput
            if let cacheWriteInput = usage.cacheWriteInput {
                state.cacheWriteInputTokens += cacheWriteInput
                state.cacheWriteSamples += 1
            }
            state.outputTokens += usage.output
            state.totalTokens += usage.totalTokens > 0 ? usage.totalTokens : usage.input + usage.output
        }
        mark(.modelCompleted)
    }

    func recordCallStarted(id: String, name: String, kind: CallKind) {
        let elapsedMs = Self.milliseconds(startedAt.duration(to: clock.now))
        let started = state.withLock { state in
            guard !state.finished, state.calls[id] == nil else { return false }
            state.calls[id] = Call(kind: kind, name: name, startedMs: elapsedMs)
            state.callCounts[kind, default: [:]][name, default: 0] += 1
            return true
        }
        guard started else { return }
        if kind == .tool { mark(.toolStarted) }
        LogContext.$latency.withValue(self) {
            Log.agent.info("AgentCall.start kind=\(kind.rawValue) id=\(id) name=\(name)")
        }
    }

    func recordCallCompleted(id: String, failed: Bool, resultBytes: Int? = nil) {
        let elapsedMs = Self.milliseconds(startedAt.duration(to: clock.now))
        let completed = state.withLock { state -> (Call, Int64)? in
            guard !state.finished, let call = state.calls.removeValue(forKey: id) else { return nil }
            let duration = max(0, elapsedMs - call.startedMs)
            state.callDurations[call.kind, default: 0] += duration
            if failed { state.callFailures[call.kind, default: 0] += 1 }
            if call.kind == .tool { state.toolIntervals.append(call.startedMs...max(call.startedMs, elapsedMs)) }
            if call.kind == .function && call.name.hasPrefix("ox.web.browser.") {
                state.browserResultBytes += resultBytes ?? 0
            }
            return (call, duration)
        }
        guard let (call, duration) = completed else { return }
        if call.kind == .tool { mark(.toolCompleted) }
        LogContext.$latency.withValue(self) {
            Log.agent.info("AgentCall.end kind=\(call.kind.rawValue) id=\(id) name=\(call.name) outcome=\(failed ? "failed" : "completed") durationMs=\(duration) resultBytes=\(resultBytes.map(String.init) ?? "n/a")")
        }
    }

    func recordHandoff(_ duration: Duration) {
        state.withLock { state in
            guard !state.finished else { return }
            state.handoffs += 1
            state.handoffMs += Self.milliseconds(duration)
        }
    }

    private func toolWallMilliseconds(_ intervals: [ClosedRange<Int64>]) -> Int64 {
        var end: Int64 = 0
        var total: Int64 = 0
        for interval in intervals.sorted(by: { $0.lowerBound < $1.lowerBound }) {
            total += max(0, interval.upperBound - max(end, interval.lowerBound))
            end = max(end, interval.upperBound)
        }
        return total
    }

    func finish(outcome: String, client: String, model: String) {
        let now = clock.now
        let totalMs = Self.milliseconds(startedAt.duration(to: now))
        let summary = state.withLock { state -> String? in
            guard !state.finished else { return nil }
            state.finished = true
            let completedCount = state.counts[.completed, default: 0] + 1
            state.counts[.completed] = completedCount
            state.events.append(Event(milestone: .completed, label: Milestone.completed.rawValue, elapsedMs: totalMs))

            func first(_ milestone: Milestone) -> Int64? {
                state.events.first(where: { $0.milestone == milestone })?.elapsedMs
            }

            func delta(_ start: Milestone, _ end: Milestone) -> Int64? {
                guard let startMs = first(start), let endMs = first(end) else { return nil }
                return max(0, endMs - startMs)
            }

            let queueMs = delta(.submitted, .consumed)
            let prepareMs = delta(.consumed, .modelStarted)
            let ttftMs = delta(.modelStarted, .firstToken)
            let segments: [(String, Milestone, Milestone)] = [
                ("configure", .runStarted, .agentConfigured),
                ("manifests", .manifestsStarted, .manifestsReady),
                ("prompt", .manifestsReady, .promptReady),
                ("agentQueue", .agentSubmitted, .agentStarted),
                ("requestBody", .modelStarted, .requestBodyReady),
                ("requestSetup", .modelStarted, .httpStarted),
                ("responseHeaders", .httpStarted, .responseHeaders),
                ("headersToToken", .responseHeaders, .firstToken),
                ("modelToText", .modelStarted, .firstTextReceived),
                ("textDelivery", .firstTextReceived, .firstTextVisible),
            ]
            let segmentSummary = segments.map { name, start, end in
                "\(name)Ms=\(value(delta(start, end)))"
            }.joined(separator: " ")
            let firstThinkingMs = first(.firstThinkingReceived)
            let firstTextMs = first(.firstTextReceived)
            let firstVisibleMs = first(.firstTextVisible)
            let openToolIntervals = state.calls.values.filter { $0.kind == .tool }.map { min($0.startedMs, totalMs)...totalMs }
            let toolWallMs = toolWallMilliseconds(state.toolIntervals + openToolIntervals)
            func calls(_ kind: CallKind) -> String {
                (state.callCounts[kind] ?? [:]).sorted { $0.key < $1.key }.map { "\($0.key):\($0.value)" }.joined(separator: ",")
            }
            func tokens(_ count: Int) -> String { state.usageSamples > 0 ? String(count) : "n/a" }
            let browserCalls = (state.callCounts[.function] ?? [:]).filter { $0.key.hasPrefix("ox.web.browser.") }.values.reduce(0, +)
            let usageComplete = state.missingUsage == 0 && state.counts[.modelCompleted, default: 0] == state.counts[.modelStarted, default: 0]
            let timeline = state.events.map { "\($0.label):\($0.elapsedMs)" }.joined(separator: ",")
            let cacheWrite = state.cacheWriteSamples > 0 ? String(state.cacheWriteInputTokens) : "n/a"
            return "AgentLatency.summary conversation=\(conversationID) submission=\(submissionID.uuidString) kind=\(kind) outcome=\(outcome) client=\(client) model=\(model) totalMs=\(totalMs) queueMs=\(value(queueMs)) prepareMs=\(value(prepareMs)) ttftMs=\(value(ttftMs)) \(segmentSummary) firstThinkingMs=\(value(firstThinkingMs)) firstTextMs=\(value(firstTextMs)) firstVisibleMs=\(value(firstVisibleMs)) toolWallMs=\(toolWallMs) handoffs=\(state.handoffs) handoffMs=\(state.handoffMs) modelTurns=\(state.counts[.modelStarted, default: 0]) modelRoundTrips=\(state.counts[.modelStarted, default: 0] - state.compactionTurns) browserCalls=\(browserCalls) browserResultBytes=\(state.browserResultBytes) compactionTurns=\(state.compactionTurns) toolCalls=\(state.counts[.toolStarted, default: 0]) toolFailures=\(state.callFailures[.tool, default: 0]) toolMs=\(state.callDurations[.tool, default: 0]) tools=[\(calls(.tool))] functionCalls=\((state.callCounts[.function] ?? [:]).values.reduce(0, +)) functionFailures=\(state.callFailures[.function, default: 0]) functionMs=\(state.callDurations[.function, default: 0]) functions=[\(calls(.function))] unfinishedCalls=\(state.calls.count) usageSamples=\(state.usageSamples) missingUsage=\(state.missingUsage) usageComplete=\(usageComplete) tokens=\(tokens(state.totalTokens)) input=\(tokens(state.inputTokens)) cached=\(tokens(state.cachedInputTokens)) cacheWrite=\(cacheWrite) output=\(tokens(state.outputTokens)) timeline=\(timeline)"
        }
        if let summary { Log.perf.info(summary) }
    }

    static func milliseconds(_ duration: Duration) -> Int64 {
        let components = duration.components
        return components.seconds * 1_000 + components.attoseconds / 1_000_000_000_000_000
    }

    private func value(_ milliseconds: Int64?) -> String {
        milliseconds.map(String.init) ?? "n/a"
    }
}

nonisolated final class Logger: @unchecked Sendable {
    enum Level: Int, Comparable {
        case debug = 0, info, warning, error
        static func < (l: Level, r: Level) -> Bool { l.rawValue < r.rawValue }

        var name: String {
            switch self {
            case .debug:   return "debug"
            case .info:    return "info"
            case .warning: return "warning"
            case .error:   return "error"
            }
        }
    }

    static let shared = Logger(category: "App")
    static let launchID = String(UUID().uuidString.prefix(8)).lowercased()
    static let launchedAt = Date()

    #if DEBUG
    var minLevel: Level = .debug
    #else
    var minLevel: Level = .info
    #endif
    var isEnabled: Bool = true

    let category: String
    private let oslog: os.Logger

    init(category: String) {
        let subsystem = Bundle.main.bundleIdentifier ?? "ai.openox"
        self.category = category
        self.oslog = os.Logger(subsystem: subsystem, category: category)
    }

    func debug(_ msg: @autoclosure () -> String, error: (any Error)? = nil, file: String = #fileID, line: Int = #line)   { emit(.debug, msg, error, file, line) }
    func info(_ msg: @autoclosure () -> String, error: (any Error)? = nil, file: String = #fileID, line: Int = #line)    { emit(.info, msg, error, file, line) }
    func warning(_ msg: @autoclosure () -> String, error: (any Error)? = nil, file: String = #fileID, line: Int = #line) { emit(.warning, msg, error, file, line) }
    func error(_ msg: @autoclosure () -> String, error: (any Error)? = nil, file: String = #fileID, line: Int = #line)   { emit(.error, msg, error, file, line) }

    private func emit(_ level: Level, _ msg: () -> String, _ error: (any Error)?, _ file: String, _ line: Int) {
        guard isEnabled, level >= minLevel else { return }
        let message = msg()
        let correlation = LogContext.correlation
        let failure = error.map { LogError($0) }
        let rendered = [correlation.description, message, failure.map { "error=\($0.summary)" } ?? ""]
            .filter { !$0.isEmpty }.joined(separator: " ")
        let loc = Self.loc(file, line)
        let thread = Self.currentThread()
        let date = Date()
        switch level {
        case .debug:   oslog.debug("\(loc, privacy: .public) \(rendered, privacy: .public)")
        case .info:    oslog.info("\(loc, privacy: .public) \(rendered, privacy: .public)")
        case .warning: oslog.warning("\(loc, privacy: .public) \(rendered, privacy: .public)")
        case .error:   oslog.error("\(loc, privacy: .public) \(rendered, privacy: .public)")
        }
        LogFile.shared.append(LogEntry(id: 0, date: date, level: level, category: category, thread: thread, location: loc,
                                       message: message, correlation: correlation, error: failure))
    }

    private static func loc(_ file: String, _ line: Int) -> String {
        let f = (file as NSString).lastPathComponent
        return "[\(f):\(line)]"
    }

    private static func currentThread() -> String {
        if Thread.isMainThread { return "main" }
        if let name = Thread.current.name, !name.isEmpty { return name }
        var tid: UInt64 = 0
        pthread_threadid_np(nil, &tid)
        return "t\(tid)"
    }
}

nonisolated enum Log {
    static let app      = Logger.shared
    static let ui       = Logger(category: "UI")
    static let agent    = Logger(category: "Agent")
    static let network  = Logger(category: "Network")
    static let service  = Logger(category: "Service")
    static let webView  = Logger(category: "WebView")
    static let webFetch = Logger(category: "WebFetch")
    static let session  = Logger(category: "Session")
    static let perf     = Logger(category: "Perf")
}

nonisolated enum Signpost {
    static let poi = OSSignposter(subsystem: Bundle.main.bundleIdentifier ?? "ai.openox", category: .pointsOfInterest)
}

nonisolated struct LogEntry: Sendable {
    let id: Int
    let date: Date
    let level: Logger.Level
    let category: String
    let thread: String
    let location: String
    let message: String
    let correlation: LogCorrelation
    let error: LogError?

    func matches(_ needle: String) -> Bool {
        message.localizedCaseInsensitiveContains(needle) || category.localizedCaseInsensitiveContains(needle)
            || correlation.matches(needle) || error?.summary.localizedCaseInsensitiveContains(needle) == true
    }
}

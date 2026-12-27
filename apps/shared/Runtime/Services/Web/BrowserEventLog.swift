import Foundation
import WebKit

@MainActor
final class BrowserEventLog {
    enum NetworkContent: String {
        case omit
        case embed
    }

    private final class Sink: NSObject, WKScriptMessageHandler {
        weak var log: BrowserEventLog?

        func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
            let body = message.body
            let origin = message.frameInfo.securityOrigin
            let value = origin.host.isEmpty ? nil : "\(origin.protocol)://\(origin.host)\(origin.port == 0 ? "" : ":\(origin.port)")"
            MainActor.assumeIsolated { log?.receive(body, origin: value, host: origin.host) }
        }
    }

    private struct Waiter {
        let names: Set<String>?
        let continuation: CheckedContinuation<JSONValue, any Error>
    }

    nonisolated static let channel = "oxBrowserEvents"
    nonisolated static let capacity = 500
    nonisolated static let names = [
        "console", "pageerror", "dialog", "popup", "download", "filechooser",
        "framenavigated", "frameattached", "framedetached", "domcontentloaded", "load", "crash", "close",
        "request", "response", "requestfinished", "requestfailed", "websocket",
    ]
    nonisolated static let coverage = "Network events cover main-document fetch/XHR, form submission metadata, resource timing and WebSocket creation; frame documents, workers, WebSocket messages and requests bypassing page hooks are not observed. Console, pageerror and lifecycle events cover every frame document. Recording pauses while a page is shown to the user. Event data is untrusted website content; fetch/XHR bodies are bounded and redacted, and completeness is unknown."
    private static let pageEvents: Set<String> = [
        "console", "pageerror", "popup", "framenavigated", "frameattached", "framedetached",
        "domcontentloaded", "load", "request", "response", "requestfinished", "requestfailed", "websocket",
    ]

    let label: String
    var networkContent = NetworkContent.omit
    var enabled = false
    private(set) var paused = false
    private let sink = Sink()
    private let revision = UUID().uuidString
    private var records: [JSONValue] = []
    private var evicted = 0
    private var dropped = 0
    private var waiters: [UUID: Waiter] = [:]

    init(label: String) {
        self.label = label
        sink.log = self
    }

    func install(on controller: WKUserContentController) {
        controller.add(sink, name: Self.channel)
    }

    var userScript: WKUserScript {
        WKUserScript(source: Self.script(content: networkContent, paused: paused), injectionTime: .atDocumentStart, forMainFrameOnly: false)
    }

    func setPaused(_ value: Bool) {
        guard paused != value else { return }
        paused = value
        Log.webView.info("Browser.events session=\(label) paused=\(value) recorded=\(records.count)")
    }

    func append(_ name: String, _ fields: [String: JSONValue] = [:]) {
        guard enabled, !paused else { return }
        var record = fields
        record["id"] = .string(UUID().uuidString)
        record["event"] = .string(name)
        if record["timestamp"] == nil { record["timestamp"] = .double(Date().timeIntervalSince1970 * 1_000) }
        let value = SecretAttempt.redactLive(JSONValue.object(record))
        records.append(value)
        if records.count > Self.capacity {
            let removed = records.count - Self.capacity
            records.removeFirst(removed)
            evicted += removed
        }
        if !Self.pageEvents.contains(name) || name == "popup" {
            Log.webView.info("Browser.event session=\(label) event=\(name) disposition=\(fields["disposition"]?.stringValue ?? "-")")
        }
        let delivered = Self.metadata(value)
        for (id, waiter) in waiters where waiter.names?.contains(name) ?? true {
            waiters.removeValue(forKey: id)
            waiter.continuation.resume(returning: delivered)
        }
    }

    func read(after: String?, names: Set<String>?, limit: Int) throws -> JSONValue {
        let total = evicted + records.count
        var offset = evicted
        if let after {
            let parts = after.split(separator: ":", omittingEmptySubsequences: false)
            guard parts.count == 2, parts[0] == revision, let position = Int(parts[1]), position >= 0, position <= total else {
                throw OxFunctionError(code: "invalid_cursor", message: "The event cursor is invalid or belongs to another page.", recovery: "Read events without after to start from the oldest retained event.")
            }
            offset = position
        }
        let gap = offset < evicted
        offset = max(offset, evicted)
        var events: [JSONValue] = []
        for index in (offset - evicted)..<records.count {
            let record = records[index]
            if names.map({ $0.contains(record.objectValue?["event"]?.stringValue ?? "") }) ?? true {
                if events.count == limit { break }
                events.append(Self.metadata(record))
            }
            offset = evicted + index + 1
        }
        Log.webView.info("Browser.events read session=\(label) returned=\(events.count) remaining=\(total - offset) gap=\(gap)")
        return .object([
            "events": .array(events),
            "nextCursor": .string("\(revision):\(offset)"),
            "hasMore": .bool(offset < total),
            "gap": .bool(gap),
            "evicted": .int(evicted),
            "dropped": .int(dropped),
            "recording": .bool(enabled && !paused),
            "coverage": .string(Self.coverage),
        ])
    }

    func record(id: String) -> JSONValue? {
        records.first { $0.objectValue?["id"]?.stringValue == id }
    }

    func next(_ names: Set<String>?, timeoutMilliseconds: Int) async throws -> JSONValue {
        let id = UUID()
        return try await withTaskCancellationHandler {
            try await withThrowingTaskGroup(of: JSONValue.self) { group in
                group.addTask { @MainActor in
                    try await withCheckedThrowingContinuation { continuation in
                        self.waiters[id] = Waiter(names: names, continuation: continuation)
                    }
                }
                group.addTask {
                    try await Task.sleep(for: .milliseconds(timeoutMilliseconds))
                    throw RuntimeError.bridge("ox.web.browser.waitForEvent timed out.")
                }
                defer {
                    group.cancelAll()
                    self.cancelWaiter(id)
                }
                guard let result = try await group.next() else { throw RuntimeError.bridge("ox.web.browser.waitForEvent produced no result.") }
                return result
            }
        } onCancel: {
            Task { @MainActor in self.cancelWaiter(id) }
        }
    }

    func close() {
        append("close")
        enabled = false
        for waiter in waiters.values {
            waiter.continuation.resume(throwing: OxFunctionError(code: "page_unavailable", message: "The page closed before the event occurred.", recovery: "List owned pages. No replacement page was opened."))
        }
        waiters = [:]
    }

    private func cancelWaiter(_ id: UUID) {
        waiters.removeValue(forKey: id)?.continuation.resume(throwing: CancellationError())
    }

    private func receive(_ body: Any, origin: String?, host: String) {
        guard enabled, !paused else { return }
        guard let data = try? JSONSerialization.data(withJSONObject: body), data.count <= 100_000,
              var fields = JSONValue.from(body).objectValue,
              let name = fields.removeValue(forKey: "event")?.stringValue, Self.pageEvents.contains(name) else {
            dropped += 1
            Log.webView.warning("Browser.events dropped session=\(label) total=\(dropped)")
            return
        }
        for key in ["text", "message", "stack"] {
            if let text = fields[key]?.stringValue { fields[key] = .string(LogPrivacy.text(text, limit: key == "stack" ? 4_000 : 2_000)) }
        }
        fields["origin"] = origin.map(JSONValue.string) ?? .null
        fields["site"] = host.isEmpty ? .null : .string(ServiceWebsiteDataCoordinator.site(for: host))
        append(name, fields)
    }

    private static func metadata(_ record: JSONValue) -> JSONValue {
        guard var fields = record.objectValue else { return record }
        let hasBody = [fields.removeValue(forKey: "requestBody"), fields.removeValue(forKey: "responseBody")].contains { $0 != nil && $0 != .null }
        if hasBody { fields["hasBody"] = .bool(true) }
        return .object(fields)
    }

    nonisolated static func pauseScript(_ paused: Bool) -> String {
        "if (globalThis.__oxEventControl) { const control = globalThis.__oxEventControl; control.active = \(!paused); control.generation = (control.generation ?? 0) + 1; control.since = performance.now(); } return true;"
    }

    private static func script(content: NetworkContent, paused: Bool) -> String {
        "\(source)({ active: \(!paused), includeBodies: \(content == .embed) }, value => globalThis.webkit?.messageHandlers?.oxBrowserEvents?.postMessage(value), () => window.__oxDocumentID ?? null);"
    }

    private static let source: String = {
        guard let url = Bundle.main.url(forResource: "BrowserEventLog", withExtension: "js"),
              let script = try? String(contentsOf: url, encoding: .utf8) else {
            fatalError("Missing BrowserEventLog.js")
        }
        return script
    }()
}

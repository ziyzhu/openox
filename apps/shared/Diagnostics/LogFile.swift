import Foundation
import CryptoKit
import os

nonisolated final class LogFile: @unchecked Sendable {
    static let shared = LogFile()

    private static let maxBytes: UInt64 = 10 * 1024 * 1024
    private static let compactBytes = 5 * 1024 * 1024
    private static let flushThreshold = 64
    private static let inactiveCapacity = 2_000
    private static let flushDelay: TimeInterval = 2

    private var fileURL: URL?

    private let queue = DispatchQueue(label: "ai.openox.logfile", qos: .utility)
    private let oslog = os.Logger(subsystem: Bundle.main.bundleIdentifier ?? "ai.openox", category: "LogFile")
    private let encoder = JSONEncoder()
    private let decoder = JSONDecoder()
    private let timestamp: ISO8601DateFormatter = {
        let f = ISO8601DateFormatter()
        f.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return f
    }()

    private var pending: [Data] = []
    private var droppedWhileInactive = 0
    private var flushScheduled = false
    private var handle: FileHandle?

    private init() {
        for name in Self.flushNotifications {
            NotificationCenter.default.addObserver(forName: name, object: nil, queue: nil) { [weak self] _ in
                guard let self else { return }
                self.queue.async { self.flush() }
            }
        }
    }

    private struct Line: Codable {
        let ts: String
        let level: String
        let category: String
        let thread: String
        let loc: String
        let msg: String
        let launch: String?
        let conversation: String?
        let submission: String?
        let turn: String?
        let request: String?
        let error: LogError?
    }

    func append(_ entry: LogEntry) {
        queue.async {
            let correlation = entry.correlation
            let line = Line(ts: self.timestamp.string(from: entry.date), level: entry.level.name, category: entry.category,
                            thread: entry.thread, loc: entry.location, msg: entry.message, launch: correlation.launch,
                            conversation: correlation.conversation, submission: correlation.submission, turn: correlation.turn,
                            request: correlation.request, error: entry.error)
            guard let data = try? self.encoder.encode(line) else { return }
            self.pending.append(data)
            if self.fileURL == nil {
                if self.pending.count > Self.inactiveCapacity {
                    self.pending.removeFirst()
                    self.droppedWhileInactive += 1
                }
                return
            }
            if self.pending.count >= Self.flushThreshold {
                self.flush()
            } else if !self.flushScheduled {
                self.flushScheduled = true
                self.queue.asyncAfter(deadline: .now() + Self.flushDelay) {
                    self.flushScheduled = false
                    self.flush()
                }
            }
        }
    }

    func activate(in scope: ProfileScope) {
        let destination = Self.url(in: scope)
        queue.sync {
            guard fileURL != destination else { return }
            flush()
            try? handle?.close()
            handle = nil
            fileURL = destination
            if droppedWhileInactive > 0 {
                pending.insert(marker("LogFile.inactiveOverflow dropped=\(droppedWhileInactive) capacity=\(Self.inactiveCapacity)",
                                      before: pending.first), at: 0)
                droppedWhileInactive = 0
            }
            flush()
        }
    }

    private func marker(_ message: String, before next: Data? = nil) -> Data {
        let ts = next.flatMap { try? decoder.decode(Line.self, from: $0) }?.ts ?? timestamp.string(from: Date())
        let line = Line(ts: ts, level: Logger.Level.warning.name, category: "LogFile", thread: "logfile",
                        loc: "[LogFile.swift]", msg: message, launch: Logger.launchID, conversation: nil, submission: nil,
                        turn: nil, request: nil, error: nil)
        return (try? encoder.encode(line)) ?? Data()
    }

    func suspend(in scope: ProfileScope) {
        let source = Self.url(in: scope)
        queue.sync {
            guard fileURL == source else { return }
            flush()
            try? handle?.close()
            handle = nil
            fileURL = nil
        }
    }

    private static func url(in scope: ProfileScope) -> URL {
        ProfileIO.portableStateDirectory(scope.root).appendingPathComponent("logs.jsonl", isDirectory: false)
    }

    func synchronize() {
        queue.sync { flush() }
    }

    struct Page: Sendable {
        let entries: [LogEntry]
        let nextCursor: String?
    }

    private struct Filters: Encodable {
        let level: String
        let category: String?
        let query: String?
        let since: Date?
        let launch: String?
        let conversation: String?
        let request: String?
    }

    private struct Cursor: Codable {
        let version: Int
        let file: String
        let before: Int
        let anchor: String
        let filters: String
    }

    enum ReadError: LocalizedError {
        case invalidCursor
        case expiredCursor
        case invalidLimit

        var errorDescription: String? {
            switch self {
            case .invalidCursor: "Invalid log cursor or changed filters. Start a new log read."
            case .expiredCursor: "Log cursor expired after compaction or file replacement. Start a new log read."
            case .invalidLimit: "Log page limit must be an integer from 1 to 2000."
            }
        }
    }

    func snapshot(in scope: ProfileScope) async throws -> [LogEntry] {
        try await read(at: Self.url(in: scope)) { data, _ in
            data.split(separator: 0x0A).compactMap { self.entry($0) }
        }
    }

    func page(in scope: ProfileScope, limit: Int = 2_000, cursor: String? = nil, level: Logger.Level = .debug,
              category: String? = nil, query: String? = nil, since: Date? = nil,
              correlation: LogCorrelation = LogCorrelation()) async throws -> Page {
        try await read(at: Self.url(in: scope)) { data, fileURL in
            guard (1...2_000).contains(limit) else { throw ReadError.invalidLimit }
            if data.isEmpty {
                guard cursor == nil else { throw ReadError.expiredCursor }
                return Page(entries: [], nextCursor: nil)
            }
            let attributes = try FileManager.default.attributesOfItem(atPath: fileURL.path)
            guard let inode = (attributes[.systemFileNumber] as? NSNumber)?.stringValue else {
                throw CocoaError(.fileReadUnknown)
            }
            let file = Self.digest(Data(fileURL.path.utf8)) + ":" + inode
            let encoder = JSONEncoder()
            encoder.outputFormatting = .sortedKeys
            let filters = Self.digest(try encoder.encode(Filters(level: level.name, category: category, query: query, since: since,
                                                                     launch: correlation.launch, conversation: correlation.conversation,
                                                                     request: correlation.request)))
            var before = data.count
            if let cursor {
                guard cursor.count <= 2_048, let encoded = Data(base64Encoded: cursor),
                      let token = try? self.decoder.decode(Cursor.self, from: encoded),
                      token.version == 1, token.filters == filters else { throw ReadError.invalidCursor }
                guard token.file == file, token.before >= 0, token.before < data.count,
                      token.before == 0 || data[token.before - 1] == 0x0A,
                      token.anchor == Self.digest(Data(data[token.before...].prefix(while: { $0 != 0x0A }))) else {
                    throw ReadError.expiredCursor
                }
                before = token.before
            }
            var entries: [LogEntry] = []
            var hasMore = false
            for line in data[..<before].split(separator: 0x0A).reversed() {
                guard let entry = self.entry(line), entry.level >= level,
                      category == nil || category == entry.category,
                      since.map({ entry.date >= $0 }) ?? true,
                      Self.matches(entry, correlation),
                      query.map({ entry.matches($0) }) ?? true else { continue }
                if entries.count == limit {
                    hasMore = true
                    break
                }
                entries.append(entry)
            }
            var nextCursor: String?
            if hasMore, let oldest = entries.last {
                let offset = oldest.id - 1
                let token = Cursor(version: 1, file: file, before: offset,
                                   anchor: Self.digest(Data(data[offset...].prefix(while: { $0 != 0x0A }))), filters: filters)
                nextCursor = try encoder.encode(token).base64EncodedString()
            }
            return Page(entries: entries.reversed(), nextCursor: nextCursor)
        }
    }

    private static func matches(_ entry: LogEntry, _ filter: LogCorrelation) -> Bool {
        func same(_ expected: String?, _ actual: String?) -> Bool {
            guard let expected else { return true }
            return actual?.caseInsensitiveCompare(expected) == .orderedSame || entry.message.localizedCaseInsensitiveContains(expected)
        }
        return same(filter.launch, entry.correlation.launch)
            && same(filter.conversation, entry.correlation.conversation)
            && same(filter.request, entry.correlation.request)
    }

    private static func digest(_ data: Data) -> String {
        Data(SHA256.hash(data: data)).base64EncodedString()
    }

    private func entry(_ data: Data) -> LogEntry? {
        let levels: [String: Logger.Level] = ["debug": .debug, "info": .info, "warning": .warning, "error": .error]
        guard let line = try? decoder.decode(Line.self, from: data),
              let date = timestamp.date(from: line.ts), let level = levels[line.level] else { return nil }
        let correlation = LogCorrelation(launch: line.launch, conversation: line.conversation, submission: line.submission,
                                         turn: line.turn, request: line.request)
        return LogEntry(id: data.startIndex + 1, date: date, level: level, category: line.category,
                        thread: line.thread, location: line.loc, message: line.msg, correlation: correlation, error: line.error)
    }

    private func read<T: Sendable>(at fileURL: URL, _ body: @escaping @Sendable (Data, URL) throws -> T) async throws -> T {
        try await withCheckedThrowingContinuation { continuation in
            queue.async {
                do {
                    self.flush()
                    let data = FileManager.default.fileExists(atPath: fileURL.path)
                        ? try Data(contentsOf: fileURL) : Data()
                    continuation.resume(returning: try body(data, fileURL))
                } catch {
                    continuation.resume(throwing: error)
                }
            }
        }
    }

    private func flush() {
        guard fileURL != nil, !pending.isEmpty else { return }
        let chunk = pending
        pending.removeAll(keepingCapacity: true)
        do {
            let handle = try openHandle()
            var data = Data(capacity: chunk.reduce(0) { $0 + $1.count + 1 })
            for line in chunk {
                data.append(line)
                data.append(0x0A)
            }
            try handle.write(contentsOf: data)
            if try handle.offset() > Self.maxBytes { try compact() }
        } catch {
            oslog.error("flush failed: \(error, privacy: .public)")
            handle = nil
        }
    }

    private func openHandle() throws -> FileHandle {
        if let handle { return handle }
        guard let fileURL else { throw CocoaError(.fileNoSuchFile) }
        let fm = FileManager.default
        let directory = fileURL.deletingLastPathComponent()
        try fm.createDirectory(at: directory, withIntermediateDirectories: true)
        guard (try? fileURL.resourceValues(forKeys: [.isSymbolicLinkKey]).isSymbolicLink) != true else {
            throw CocoaError(.fileWriteNoPermission)
        }
        if !fm.fileExists(atPath: fileURL.path) {
            fm.createFile(atPath: fileURL.path, contents: nil)
        }
        try? AppStoragePaths.excludeFromBackup(fileURL)
        let h = try FileHandle(forWritingTo: fileURL)
        try h.seekToEnd()
        handle = h
        return h
    }

    private func compact() throws {
        guard let fileURL else { return }
        try handle?.close()
        handle = nil
        let data = try Data(contentsOf: fileURL)
        let cut = data.count - Self.compactBytes
        let start = data[cut...].firstIndex(of: 0x0A).map { $0 + 1 } ?? cut
        let oldest = Data(data[start...].prefix(while: { $0 != 0x0A }))
        var compacted = marker("LogFile.compacted droppedBytes=\(start) keptBytes=\(data.count - start)", before: oldest)
        compacted.append(0x0A)
        compacted.append(data[start...])
        try compacted.write(to: fileURL, options: .atomic)
        try AppStoragePaths.excludeFromBackup(fileURL)
    }
}

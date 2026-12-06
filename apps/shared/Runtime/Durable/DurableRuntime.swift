import Foundation
import CryptoKit
import Security
import Darwin
import Synchronization
@preconcurrency import JavaScriptCore

nonisolated final class DurableRuntime: @unchecked Sendable {
    typealias NativeHandler = @Sendable (String, JSONValue, @escaping @Sendable (JSONValue) -> Void) async throws -> JSONValue
    private let nativeHandler: NativeHandler?
    private static let thread = VirtualMachineThread.started(name: "durable-javascript")
    private let nativeQueue = DispatchQueue(label: "ox.durable.native", qos: .userInitiated)
    private let database: DurableDatabase
    private let files: DurableFileStore?
    private let storageDiagnostics: Bool
    private var context: JSContext?
    private struct TimerHandle {
        let timer: CFRunLoopTimer
        let callback: JSValue
    }
    private var timers: [Int: TimerHandle] = [:]
    private var tasks: [Int: Task<Void, Never>] = [:]
    private struct Call {
        let id: Int
        let continuation: CheckedContinuation<String, any Error>
        let action: String
        let conversation: String
        let queuedAt: ContinuousClock.Instant
        let startedAt: ContinuousClock.Instant
        let ahead: Int
    }

    struct Load: Sendable {
        var inFlight = 0
        var peak = 0
        var commands = 0
        var slow = 0

        var line: String { "durable=\(inFlight) durablePeak=\(peak) durableCommands=\(commands) durableSlow=\(slow)" }
    }

    private static let counters = Mutex(Load())
    private static let background = Mutex(false)
    static func setBackground(_ value: Bool) { background.withLock { $0 = value } }
    private static let releaseDelay = DispatchTimeInterval.seconds(1)
    private let active = Mutex<[Int: String]>([:])
    static func drainLoad() -> Load {
        counters.withLock { load in
            let sample = load
            load.peak = load.inFlight
            load.commands = 0
            load.slow = 0
            return sample
        }
    }
    private static let slowCommandMs = 250
    private static let turnActions: Set<String> = ["run", "continue", "resume", "resumeExisting", "filesystem"]
    private var calls: [Int: Call] = [:]
    private var nextID = 0
    private var nextTimerID = 0
    private var cancelledIDs: Set<Int> = []
    private var fatalError: String?

    init(databaseURL: URL, storageDiagnostics: Bool = false, fileRoot: URL? = nil, nativeHandler: NativeHandler? = nil) {
        files = fileRoot.map { DurableFileStore(root: $0, stateRoot: databaseURL.deletingLastPathComponent()) }
        database = DurableDatabase(url: databaseURL)
        self.nativeHandler = nativeHandler
        self.storageDiagnostics = storageDiagnostics
    }

    func command(_ json: String, entry: String = "agentCommand", action: String? = nil, conversation: Int? = nil) async throws -> String {
        let entries = storageDiagnostics ? ["storageConformance", "storageBenchmark"] : ["agentCommand"]
        guard entries.contains(entry) else { throw failure("Unavailable trusted entry point") }
        let queuedAt = ContinuousClock.now
        let action = action ?? entry
        let conversation = conversation.map(String.init) ?? "none"
        return try await withCheckedThrowingContinuation { continuation in
            Self.thread.perform { [self] in
                do {
                    if let fatalError { throw failure(fatalError) }
                    if context == nil { try install() }
                    nextID += 1
                    let ahead = Self.counters.withLock { load in
                        load.inFlight += 1
                        load.peak = max(load.peak, load.inFlight)
                        load.commands += 1
                        return load.inFlight - 1
                    }
                    calls[nextID] = Call(id: nextID, continuation: continuation, action: action, conversation: conversation,
                                         queuedAt: queuedAt, startedAt: .now, ahead: ahead)
                    active.withLock { $0[nextID] = "\(nextID):\(action):\(conversation)" }
                    SuspensionGuard.enter()
                    context?.objectForKeyedSubscript("__oxDurableCommand")?.call(withArguments: [entry, json, nextID])
                } catch { continuation.resume(throwing: error) }
            }
        }
    }

    private func settle(_ call: Call, _ result: Result<String, any Error>) {
        let now = ContinuousClock.now
        let waitMs = Int(TurnLatencyTrace.milliseconds(call.queuedAt.duration(to: call.startedAt)))
        let runMs = Int(TurnLatencyTrace.milliseconds(call.startedAt.duration(to: now)))
        let slow = waitMs >= Self.slowCommandMs || (runMs >= Self.slowCommandMs && !Self.turnActions.contains(call.action))
        active.withLock { $0[call.id] = nil }
        nativeQueue.asyncAfter(deadline: .now() + Self.releaseDelay) { [self] in
            releaseIdleConnection()
            SuspensionGuard.leave()
        }
        Self.counters.withLock { load in
            load.inFlight -= 1
            if slow { load.slow += 1 }
        }
        if slow {
            let bytes = (try? result.get())?.utf8.count ?? 0
            let outcome = if case .failure = result { "failed" } else { "completed" }
            Log.agent.warning("DurableRuntime.slowCommand command=\(call.id) action=\(call.action) conversation=\(call.conversation) outcome=\(outcome) waitMs=\(waitMs) runMs=\(runMs) ahead=\(call.ahead) resultBytes=\(bytes)")
        }
        call.continuation.resume(with: result)
    }

    func command(_ value: JSONValue) async throws -> JSONValue {
        let fields = value.objectValue
        let conversation = (fields?["reference"]?.objectValue?["conversationID"] ?? fields?["conversationID"])?.intValue
        return try await JSONValue.decode(Data(try await command(value.jsonString(), action: fields?["action"]?.stringValue, conversation: conversation).utf8))
    }

    func fileMounts(scope: UUID) async throws -> ReadOnlyFiles {
        let data = Data(try await command(JSONValue.object(["action": .string("fileMounts")]).jsonString()).utf8)
        guard data.count <= 1024 * 1024 else { throw failure("Read-only mount snapshot exceeds size limit") }
        let snapshot = try JSONDecoder().decode(ReadOnlyFiles.Snapshot.self, from: data)
        return try ReadOnlyFiles(snapshot: snapshot, scope: scope.uuidString,
                                 reservedPaths: VirtualFileSystem.hostRoots + ["app", "mounts", "files", "history", "chats", "skill-selections.json"])
    }

    func skillPackages(scope: UUID) async throws -> BundledSkillPackages {
        let data = Data(try await command(JSONValue.object(["action": .string("skillPackages")]).jsonString()).utf8)
        return try BundledSkillPackages(data: data, scope: scope.uuidString)
    }

    func publishFile(data: Data, filename: String, reference: JSONValue? = nil) async throws -> JSONValue {
        _ = try FileStore.validatedFilename(filename)
        let directory = reference?.objectValue?["conversationID"]?.intValue.map { "conversations/\($0)/" } ?? "imports/"
        return try await writeFile(data: data, path: directory + filename)
    }

    @discardableResult
    func writeFile(data: Data, path: String) async throws -> JSONValue {
        guard data.count <= FileLimits.fileBytes else { throw failure("File exceeds size limit") }
        return try await writeFile(size: data.count, path: path) { range in data[range] }
    }

    enum FileTransfer {
        case copy
        case move
    }

    @discardableResult
    func writeFile(contentsOf url: URL, path: String, transfer: FileTransfer = .copy) async throws -> JSONValue {
        if case .move = transfer {
            do {
                let staged: JSONValue = try await withOnceThrowingContinuation { resume in
                    nativeQueue.async { [self] in
                        resume(Result {
                            guard let files else { throw failure("No physical filesystem owner") }
                            return JSONValue.from(try files.adopt(url))
                        })
                    }
                }
                let result = try await command(.object(["action": .string("fileWriteStaged"), "path": .string(path), "file": staged]))
                Log.agent.info("Filesystem.publish moved=true")
                return result
            } catch let error as NSError where error.domain == "OxDurableFiles" && error.code == Int(EXDEV) {
                Log.agent.info("Filesystem.publish moved=false reason=cross-device")
            }
        }
        let handle = try FileHandle(forReadingFrom: url)
        defer { try? handle.close() }
        let size = Int(try handle.seekToEnd())
        guard size <= FileLimits.storedBytes else { throw failure("File exceeds size limit") }
        try handle.seek(toOffset: 0)
        return try await writeFile(size: size, path: path) { range in
            guard let data = try handle.read(upToCount: range.count), data.count == range.count else { throw CocoaError(.fileReadCorruptFile) }
            return data
        }
    }

    private func writeFile(size: Int, path: String, chunk: @escaping @Sendable (Range<Int>) throws -> Data) async throws -> JSONValue {
        try Task.checkCancellation()
        let cancelled = Mutex(false)
        let staged: JSONValue = try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { continuation in
                nativeQueue.async { [self] in
                    do {
                        guard let files, let token = try files.perform(["op": "filesStage", "size": size]) as? String else { throw failure("Cannot stage file") }
                        defer { _ = try? files.perform(["op": "release", "token": token]) }
                        for offset in stride(from: 0, to: size, by: 128 * 1024) {
                            if cancelled.withLock({ $0 }) { throw CancellationError() }
                            let bytes = try chunk(offset..<min(offset + 128 * 1024, size))
                            _ = try files.perform(["op": "write", "token": token, "offset": offset, "bytes": Array(bytes)])
                        }
                        if cancelled.withLock({ $0 }) { throw CancellationError() }
                        continuation.resume(returning: JSONValue.from(try files.perform(["op": "publish", "token": token])))
                    } catch { continuation.resume(throwing: error) }
                }
            }
        } onCancel: {
            cancelled.withLock { $0 = true }
        }
        let result = try await command(.object(["action": .string("fileWriteStaged"), "path": .string(path), "file": staged]))
        Log.agent.info("Filesystem.publish bytes=\(size) chunked=true")
        return result
    }

    func readFile(_ file: JSONValue) async throws -> Data {
        try await transferFile(file, to: nil)
    }

    func copyFile(_ file: JSONValue, to destination: URL) async throws {
        _ = try await transferFile(file, to: destination)
    }

    private func transferFile(_ file: JSONValue, to destination: URL?) async throws -> Data {
        try Task.checkCancellation()
        guard let reference = file.objectValue?["id"]?.stringValue ?? file.objectValue?["reference"]?.stringValue ?? file.objectValue?["path"]?.stringValue else { throw failure("Invalid file reference") }
        let current = try await command(.object(["action": .string("fileStat"), "path": .string(reference)]))
        guard let fields = current.objectValue?["file"]?.objectValue, let path = fields["path"]?.stringValue,
              let size = fields["size"]?.intValue, let digest = fields["sha256"]?.stringValue,
              (0...(destination == nil ? FileLimits.fileBytes : FileLimits.storedBytes)).contains(size) else { throw failure("File unavailable") }
        for key in ["path", "size", "sha256"] {
            if let expected = file.objectValue?[key], expected != fields[key] { throw failure("File changed while preparing read; reacquire its metadata") }
        }
        let operation = fields["id"] == nil ? "open" : "filesOpen"
        let cancelled = Mutex(false)
        return try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { continuation in
                nativeQueue.async { [self] in
                    do {
                        guard let files else { throw failure("No physical filesystem owner") }
                        guard let token = try files.perform(["op": operation, "path": path, "size": size]) as? String else { throw failure("Cannot pin file") }
                        defer { _ = try? files.perform(["op": "release", "token": token]) }
                        let output: FileHandle?
                        if let destination {
                            let descriptor = Darwin.open(destination.path, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW | O_CLOEXEC, 0o600)
                            guard descriptor >= 0 else { throw failure("Cannot create file snapshot") }
                            output = FileHandle(fileDescriptor: descriptor, closeOnDealloc: true)
                        } else { output = nil }
                        var completed = false
                        defer {
                            try? output?.close()
                            if !completed, output != nil, let destination { try? FileManager.default.removeItem(at: destination) }
                        }
                        var data = Data()
                        if output == nil { data.reserveCapacity(size) }
                        var offset = 0
                        while offset < size {
                            if cancelled.withLock({ $0 }) { throw CancellationError() }
                            let length = min(128 * 1024, size - offset)
                            guard let bytes = try files.perform(["op": "read", "token": token, "offset": offset, "length": length]) as? [UInt8], bytes.count == length else { throw failure("File read incomplete") }
                            if let output { try output.write(contentsOf: Data(bytes)) }
                            else { data.append(contentsOf: bytes) }
                            offset += length
                        }
                        _ = try files.perform(["op": "verify", "token": token, "sha256": digest])
                        if cancelled.withLock({ $0 }) { throw CancellationError() }
                        completed = true
                        continuation.resume(returning: data)
                    } catch { continuation.resume(throwing: error) }
                }
            }
        } onCancel: {
            cancelled.withLock { $0 = true }
        }
    }

    func releaseIdleConnectionWhenBackgrounded() {
        nativeQueue.async { [self] in releaseIdleConnection() }
    }

    private func releaseIdleConnection() {
        guard Self.background.withLock({ $0 }), active.withLock({ $0.isEmpty }), database.releaseIdleConnection() else { return }
        Log.agent.info("DurableRuntime.connectionReleased")
    }

    func readFile(descriptor: JSONValue) async throws -> Data { try await readFile(descriptor) }

    func dispose() async {
        await withCheckedContinuation { continuation in
            Self.thread.perform { [self] in
                fatalError = "Durable runtime closed; reacquire after reopening"
                for call in calls.values { settle(call, .failure(failure(fatalError!))) }
                calls.removeAll()
                for id in Array(timers.keys) { clearTimer(id) }
                for task in tasks.values { task.cancel() }
                tasks.removeAll()
                context = nil
                nativeQueue.async { [self] in
                    do {
                        _ = try database.perform("close", sql: "", params: [])
                        files?.close()
                    } catch { Log.agent.error("PiDurable database disposal failed: \(error.localizedDescription)") }
                    continuation.resume()
                }
            }
        }
    }

    private func install() throws {
        guard let vm = JSVirtualMachine(), let ctx = JSContext(virtualMachine: vm) else { throw failure("Cannot create durable context") }
        context = ctx
        ctx.exceptionHandler = { [weak self] _, error in
            guard let self else { return }
            let message = (error?.toString() ?? "Unknown JavaScript exception") + "\n" + (error?.objectForKeyedSubscript("stack")?.toString() ?? "")
            self.fatalError = message
            let calls = self.calls
            self.calls.removeAll()
            for call in calls.values { self.settle(call, .failure(self.failure(message))) }
            Log.agent.error("PiDurable JavaScript exception: \(message)")
        }
        let request: @convention(block) (Int, String) -> Void = { [weak self] id, json in
            guard let self else { return }
            if id == 0 {
                if let data = json.data(using: .utf8), let request = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
                   let params = request["params"] as? [String: Any], let id = params["id"] as? Int {
                    self.cancelledIDs.insert(id)
                    self.tasks[id]?.cancel()
                }
                return
            }
            self.nativeQueue.async { [weak self] in self?.performNative(id: id, json: json) }
        }
        let complete: @convention(block) (Int, JSValue, JSValue) -> Void = { [weak self] id, json, error in
            guard let self, let call = self.calls.removeValue(forKey: id) else { return }
            if !error.isNull && !error.isUndefined {
                let message = error.toString() ?? "Unknown native command failure"
                if let value = JSONValue.parse(jsonString: message), let failure = OxFunctionError(value: value) {
                    self.settle(call, .failure(failure))
                } else { self.settle(call, .failure(self.failure(message))) }
            }
            else { self.settle(call, .success(json.toString() ?? "null")) }
        }
        let timer: @convention(block) (JSValue, Double) -> Int = { [weak self] callback, ms in
            guard let self else { return 0 }
            self.nextTimerID += 1
            let id = self.nextTimerID
            let fireDate = CFAbsoluteTimeGetCurrent() + max(0.001, ms / 1000)
            let timer = CFRunLoopTimerCreateWithHandler(nil, fireDate, 0, 0, 0) { [weak self] _ in
                guard let self, let timer = self.timers.removeValue(forKey: id) else { return }
                timer.callback.call(withArguments: [])
            }!
            self.timers[id] = TimerHandle(timer: timer, callback: callback)
            CFRunLoopAddTimer(CFRunLoopGetCurrent(), timer, .defaultMode)
            return id
        }
        let clear: @convention(block) (Int) -> Void = { [weak self] id in self?.clearTimer(id) }
        let log: @convention(block) (String, String) -> Void = { level, message in
            switch level {
            case "error": Log.agent.error("PiDurable: \(message)")
            case "warning": Log.agent.warning("PiDurable: \(message)")
            case "info": Log.agent.info("PiDurable: \(message)")
            default: Log.agent.debug("PiDurable: \(message)")
            }
        }
        let randomBytes: @convention(block) (Int) -> [UInt8]? = { count in
            guard (0...65_536).contains(count) else { return nil }
            if count == 0 { return [] }
            var bytes = [UInt8](repeating: 0, count: count)
            guard SecRandomCopyBytes(kSecRandomDefault, count, &bytes) == errSecSuccess else { return nil }
            return bytes
        }
        ctx.setObject(randomBytes, forKeyedSubscript: "__oxDurableRandomBytes" as NSString)
        ctx.setObject(log, forKeyedSubscript: "__oxDurableLog" as NSString)
        ctx.setObject(request, forKeyedSubscript: "__oxDurableRequest" as NSString)
        ctx.setObject(complete, forKeyedSubscript: "__oxDurableComplete" as NSString)
        ctx.setObject(timer, forKeyedSubscript: "__oxDurableTimer" as NSString)
        ctx.setObject(clear, forKeyedSubscript: "__oxDurableClearTimer" as NSString)
        let now: @convention(block) () -> Double = { Double(DispatchTime.now().uptimeNanoseconds) / 1_000_000 }
        ctx.setObject(now, forKeyedSubscript: "__oxDurableNow" as NSString)
        let resource = storageDiagnostics ? "harness-storage" : "harness"
        guard let url = Bundle.main.url(forResource: resource, withExtension: "js", subdirectory: "PiDurable.bundle") else {
            context = nil
            throw failure("Missing PiDurable.bundle; run bun run build:agent before building")
        }
        ctx.evaluateScript(try String(contentsOf: url, encoding: .utf8), withSourceURL: URL(string: "ox-trusted://harness.js"))
        ctx.evaluateScript("""
            globalThis.__oxDurableCommand = (entry, json, id) => {
                Promise.resolve().then(() => OxDurable[entry](JSON.parse(json))).then(
                    value => __oxDurableComplete(id, JSON.stringify(value), null),
                    error => __oxDurableComplete(id, null, typeof error.code === 'string' && typeof error.recovery === 'string'
                        ? JSON.stringify({ code: error.code, message: error.message, recovery: error.recovery })
                        : String(error) + '\\n' + (error.stack || ''))
                );
            };
            """, withSourceURL: URL(string: "ox-trusted://durable-command.js"))
        if let fatalError { throw failure(fatalError) }
        Log.agent.info("PiDurable trusted context opened")
    }

    private func clearTimer(_ id: Int) {
        guard let timer = timers.removeValue(forKey: id) else { return }
        CFRunLoopTimerInvalidate(timer.timer)
    }

    private func performNative(id: Int, json: String) {
        do {
            let value = try JSONSerialization.jsonObject(with: Data(json.utf8)) as? [String: Any]
            guard let method = value?["method"] as? String, let params = value?["params"] as? [String: Any] else { throw failure("Invalid native request") }
            switch method {
            case "files":
                guard let files else { throw failure("Native filesystem is not installed in this runtime") }
                deliver(id, value: try files.perform(params))
            case "sql":
                if params["op"] as? String != "close" { try files?.acquire() }
                guard let op = params["op"] as? String, let sql = params["sql"] as? String, let bindings = params["params"] as? [Any] else { throw failure("Invalid SQL request") }
                deliver(id, value: try database.perform(op, sql: sql, params: bindings) {
                    self.active.withLock { $0.sorted { $0.key < $1.key }.prefix(4).map(\.value).joined(separator: ",") }
                })
                releaseIdleConnection()
            case "uuid": deliver(id, value: UUID().uuidString)
            case "report":
                Log.agent.warning("PiDurable report: \(params["message"] as? String ?? "unknown")")
                deliver(id, value: NSNull())
            default:
                guard let nativeHandler else { throw failure("Unavailable native capability") }
                let params = JSONValue.from(params)
                Self.thread.perform { [weak self] in
                    guard let self else { return }
                    guard !self.cancelledIDs.contains(id) else { self.finish(id, json: "null", error: "Native operation cancelled"); return }
                    self.tasks[id] = Task { [weak self] in
                        do {
                            let value = try await nativeHandler(method, params) { [weak self] event in self?.stream(id, event: event) }
                            self?.finish(id, json: value.jsonString(), error: nil)
                        } catch { self?.finish(id, json: "null", error: OxFunctionError.from(error).value.jsonString()) }
                    }
                }
            }
        } catch { finish(id, json: "null", error: error.localizedDescription) }
    }

    private func stream(_ id: Int, event: JSONValue) {
        let json = event.jsonString()
        Self.thread.perform { [weak self] in
            guard let self, self.tasks[id] != nil, !self.cancelledIDs.contains(id) else { return }
            self.context?.objectForKeyedSubscript("OxDurable")?.invokeMethod("streamEvent", withArguments: [id, json])
        }
    }

    private func deliver(_ id: Int, value: Any) {
        do { finish(id, json: try jsonString(value), error: nil) }
        catch { finish(id, json: "null", error: error.localizedDescription) }
    }
    private func finish(_ id: Int, json: String, error: String?) {
        Self.thread.perform { [weak self] in
            guard let self else { return }
            self.tasks.removeValue(forKey: id)
            self.cancelledIDs.remove(id)
            self.context?.objectForKeyedSubscript("OxDurable")?.invokeMethod("deliver", withArguments: [id, json, error as Any? ?? NSNull()])
        }
    }
    private func jsonString(_ value: Any) throws -> String {
        String(decoding: try JSONSerialization.data(withJSONObject: value, options: [.fragmentsAllowed, .sortedKeys]), as: UTF8.self)
    }
    private func failure(_ message: String) -> NSError {
        NSError(domain: "OxDurableRuntime", code: 1, userInfo: [NSLocalizedDescriptionKey: message])
    }
}

private nonisolated enum SuspensionGuard {
    private struct State {
        var holders = 0
        var release: DispatchSemaphore?
    }
    private static let state = Mutex(State())

    static func enter() {
        #if os(iOS)
        let release: DispatchSemaphore? = state.withLock { state in
            state.holders += 1
            guard state.release == nil else { return nil }
            let semaphore = DispatchSemaphore(value: 0)
            state.release = semaphore
            return semaphore
        }
        guard let release else { return }
        ProcessInfo.processInfo.performExpiringActivity(withReason: "DurableRuntime") { expired in
            guard expired else { return release.wait() }
            let holders = state.withLock { state in
                if state.release === release { state.release = nil }
                return state.holders
            }
            if holders > 0 { Log.agent.warning("DurableRuntime.suspensionGuardExpired holders=\(holders)") }
            release.signal()
        }
        #endif
    }

    static func leave() {
        #if os(iOS)
        let release: DispatchSemaphore? = state.withLock { state in
            state.holders -= 1
            guard state.holders == 0 else { return nil }
            defer { state.release = nil }
            return state.release
        }
        release?.signal()
        #endif
    }
}

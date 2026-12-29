import Foundation

@MainActor
enum ProfileRPC {
    static func description(for runtime: any ProfileRuntime) -> JSONValue {
        .object([
            "implementation": .object([
                "name": .string("Ox"),
                "version": .string(Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "unknown"),
                "build": .string(Bundle.main.object(forInfoDictionaryKey: "CFBundleVersion") as? String ?? "unknown"),
            ]),
            "device": .object(["name": .string(Device.name)]),
            "profile": StorageRoot.shared.active.map { .object(["id": .string($0.id.uuidString), "name": .string($0.name)]) } ?? .null,
            "protocols": .object([
                "rpc": versions([ProfileProtocol.contractVersion]),
                "repository": versions(RuntimeProtocols.repository),
            ]),
            "methods": .array(methods(for: runtime).map { .string($0.rawValue) }),
        ])
    }

    private static func methods(for runtime: any ProfileRuntime) -> [ProfileProtocol.Method] {
        ProfileProtocol.Method.allCases.filter { runtime.automation != nil || !ProfileProtocol.automationMethods.contains($0) }
    }

    private static func versions(_ values: [Int]) -> JSONValue { .array(values.map { .int($0) }) }

    static func handle(
        _ data: Data, runtime: any ProfileRuntime, download: FileDownload,
        admit: @MainActor () -> String? = { nil }
    ) async -> JSONValue? {
        guard let value = try? await JSONValue.decode(data) else {
            return failure(id: .null, code: -32700, message: "Parse error")
        }
        if case .array(let requests) = value {
            guard !requests.isEmpty, requests.count <= 64 else { return failure(id: .null, code: -32600, message: "Invalid Request") }
            var responses: [JSONValue] = []
            for value in requests {
                if let response = await request(value, runtime: runtime, download: download, admit: admit) { responses.append(response) }
            }
            return responses.isEmpty ? nil : .array(responses)
        }
        return await request(value, runtime: runtime, download: download, admit: admit)
    }

    private static func request(
        _ value: JSONValue, runtime: any ProfileRuntime, download: FileDownload, admit: @MainActor () -> String?
    ) async -> JSONValue? {
        guard let fields = value.objectValue,
              fields["jsonrpc"] == .string("2.0"),
              let name = fields["method"]?.stringValue,
              validID(fields["id"]) else {
            return failure(id: .null, code: -32600, message: "Invalid Request")
        }
        if let message = admit() {
            return fields["id"] == nil ? nil : failure(id: fields["id"] ?? .null, code: -32001, message: message)
        }
        let reply = Reply(requestID: fields["id"] ?? .null, method: name)
        let response: JSONValue = await withTaskCancellationHandler { await withCheckedContinuation { continuation in
            reply.completion = { continuation.resume(returning: $0) }
            guard let method = ProfileProtocol.Method(rawValue: name) else {
                reply.failure("Method not found", code: -32601)
                return
            }
            let params = fields["params"] == .array([]) ? JSONValue.object([:]) : fields["params"] ?? .object([:])
            guard params.objectValue != nil else {
                reply.failure("Parameters must be an object", code: -32602)
                return
            }
            LogContext.$request.withValue(reply.logRequest) {
                do { try ProfileProtocol.invoke(method, params: params, runtime: runtime, download: download, reply: reply) }
                catch {
                    Log.app.warning("ProfileRPC.invalidParams method=\(name)", error: error)
                    reply.failure("Invalid params", code: -32602)
                }
            }
        } } onCancel: {
            Task { @MainActor in reply.abandon() }
        }
        return fields["id"] == nil ? nil : response
    }

    private static func validID(_ id: JSONValue?) -> Bool {
        switch id {
        case nil, .null, .string, .int, .double: true
        default: false
        }
    }

    private static func failure(id: JSONValue, code: Int, message: String, data: JSONValue? = nil) -> JSONValue {
        var error: [String: JSONValue] = ["code": .int(code), "message": .string(message)]
        if let data { error["data"] = data }
        return .object(["jsonrpc": .string("2.0"), "id": id, "error": .object(error)])
    }

    final class Reply {
        private let requestID: JSONValue
        private let method: String
        fileprivate var completion: ((JSONValue) -> Void)?
        var onAbandon: (() -> Void)?
        private let startedAt = ContinuousClock.now
        var id: String { requestID.jsonString() }
        let logRequest: LogRequest?

        init(requestID: JSONValue, method: String) {
            self.requestID = requestID
            self.method = method
            switch requestID {
            case .string(let value): logRequest = LogRequest(id: String(value.prefix(64)))
            case .int(let value): logRequest = LogRequest(id: String(value))
            default: logRequest = nil
            }
        }

        func abandon() {
            guard completion != nil, let onAbandon else { return }
            LogContext.$request.withValue(logRequest) {
                Log.app.info("ProfileRPC.abandoned method=\(method)")
            }
            onAbandon()
        }

        func success() { success(JSONValue.object([:])) }

        func success<T: Encodable>(_ value: T) {
            do {
                send(.object(["jsonrpc": .string("2.0"), "id": requestID, "result": try json(value)]))
            } catch {
                failure("Internal error", code: -32603)
            }
        }

        func failure(_ message: String, code: Int = -32000) {
            send(ProfileRPC.failure(id: requestID, code: code, message: message))
        }

        func failure<T: Encodable>(_ message: String, data: T) {
            do { send(ProfileRPC.failure(id: requestID, code: -32000, message: message, data: try json(data))) }
            catch { failure("Internal error", code: -32603) }
        }

        func complete<T: Encodable>(_ value: T, error: String?) {
            if let error { failure(error, data: value) }
            else { success(value) }
        }

        func complete(_ result: Result<JSONValue, Error>) {
            switch result {
            case .success(let value): success(JSONValue.object(["value": value]))
            case .failure(let error): failure(error.localizedDescription)
            }
        }

        private func json<T: Encodable>(_ value: T) throws -> JSONValue {
            try JSONDecoder().decode(JSONValue.self, from: JSONEncoder().encode(value))
        }

        private func send(_ value: JSONValue) {
            guard let completion else {
                Log.app.error("ProfileRPC duplicate response method=\(method)")
                return
            }
            self.completion = nil
            onAbandon = nil
            let error = value.objectValue?["error"]?.objectValue
            let code = error?["code"]?.intValue ?? 0
            let durationMs = TurnLatencyTrace.milliseconds(startedAt.duration(to: .now))
            LogContext.$request.withValue(logRequest) {
                if code == 0 {
                    Log.app.debug("ProfileRPC.completed method=\(method) durationMs=\(durationMs)")
                } else {
                    let message = LogPrivacy.text(error?["message"]?.stringValue ?? "", limit: 300)
                    Log.app.warning("ProfileRPC.failed method=\(method) code=\(code) durationMs=\(durationMs) message=\"\(message)\"")
                }
            }
            logRequest?.finish()
            completion(value)
        }
    }
}

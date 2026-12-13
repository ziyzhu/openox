import Darwin
import Foundation
import ImageIO
import Synchronization
import UniformTypeIdentifiers

nonisolated struct WebFetchRequest: Sendable {
    let url: URL

    init(url value: String) throws {
        guard let url = URL(string: value), WebFetchURLPolicy.allows(url) else { throw WebFetchError.invalidURL }
        self.url = url
    }
}

nonisolated struct WebFetchResponse: Sendable {
    let requestedURL: URL
    let url: URL
    let status: Int
    let statusText: String
    let headers: [String: String]
    let data: Data

    var ok: Bool { (200...299).contains(status) }
    var redirected: Bool { requestedURL != url }
    var mimeType: String {
        let value = headers["content-type"]?.split(separator: ";", maxSplits: 1).first
        return value.map(String.init)?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            ?? "application/octet-stream"
    }
    var suggestedFilename: String { WebFetchFilename.make(url: url, mimeType: mimeType) }
    var kind: FileItem.Kind {
        if mimeType == "text/html" || mimeType == "application/xhtml+xml" { return .html }
        guard let type = UTType(mimeType: mimeType) else { return .file }
        if type.conforms(to: .image) { return .image }
        if type.conforms(to: .pdf) { return .pdf }
        if type.conforms(to: .text) || type.conforms(to: .sourceCode)
            || type.conforms(to: .json) || type.conforms(to: .commaSeparatedText) { return .text }
        return .file
    }

    func json() -> JSONValue {
        .object([
            "ok": .bool(ok),
            "status": .int(status),
            "statusText": .string(statusText),
            "url": .string(url.absoluteString),
            "redirected": .bool(redirected),
            "headers": .object(headers.mapValues(JSONValue.string)),
        ])
    }
}

nonisolated enum WebFetchError: LocalizedError, Sendable {
    case invalidURL
    case responseTooLarge
    case executionTooLarge
    case invalidResponse
    case tooManyRedirects
    case privateAddress
    case invalidText

    var errorDescription: String? {
        switch self {
        case .invalidURL: "ox.web.fetch: url must be a public HTTP or HTTPS URL"
        case .responseTooLarge: "ox.web.fetch: response exceeded the 10 MiB limit"
        case .executionTooLarge: "ox.web.fetch: responses exceeded the 20 MiB execution limit"
        case .invalidResponse: "ox.web.fetch: server returned an invalid response"
        case .tooManyRedirects: "ox.web.fetch: response exceeded the five-redirect limit"
        case .privateAddress: "ox.web.fetch: host did not resolve to only public addresses"
        case .invalidText: "HTTP response body is not valid text"
        }
    }
}

nonisolated enum WebAttachmentError: LocalizedError, Sendable {
    case tooMany
    case tooLarge
    case unsupportedImage(String)
    case contentTypeMismatch(String, String)
    case invalidImage
    case imageTooLarge
    case invalidPDF
    case invalidText

    var errorDescription: String? {
        switch self {
        case .tooMany: "Attachments: one JavaScript execution may attach at most four sources"
        case .tooLarge: "Attachments: exceeded the attachment size limit (10 MiB per source, 20 MiB per execution)"
        case .unsupportedImage(let type): "Attachments: unsupported image content type \(type)"
        case .contentTypeMismatch(let declared, let decoded): "Attachments: declared content type \(declared) does not match \(decoded)"
        case .invalidImage: "Attachments: source was not a supported raster image"
        case .imageTooLarge: "Attachments: image exceeded the 40 megapixel limit"
        case .invalidPDF: "Attachments: source was not a valid PDF"
        case .invalidText: "Attachments: text source was not valid UTF-8"
        }
    }
}

nonisolated enum WebFetchURLPolicy {
    private static let ipv4Mapped: [UInt8] = Array(repeating: 0, count: 10) + [0xff, 0xff]
    private static let nat64: [UInt8] = [0x00, 0x64, 0xff, 0x9b] + Array(repeating: 0, count: 8)

    static func allows(_ url: URL) -> Bool {
        guard let scheme = url.scheme?.lowercased(), scheme == "http" || scheme == "https",
              url.user == nil, url.password == nil else { return false }
        if isServicesEndpoint(url) || isSimulatorFixture(url) { return true }
        guard url.port == nil || url.port == 80 || url.port == 443 else { return false }
        return hasPublicHost(url)
    }

    static func allowsResolved(_ url: URL, allowsTailscale: Bool = false) async -> Bool {
        guard allows(url) else { return false }
        if isServicesEndpoint(url) || isSimulatorFixture(url) { return true }
        if allowsTailscale, isTailscaleName(url) { return await resolvesTailscaleHost(url) }
        return await resolvesPublicHost(url)
    }

    static func resolvesTailscaleHost(_ url: URL) async -> Bool {
        guard isTailscaleName(url), let host = host(of: url) else { return false }
        let addresses = await resolve(host)
        return !addresses.isEmpty && addresses.allSatisfy(isTailscale)
    }

    private static func isTailscaleName(_ url: URL) -> Bool {
        url.scheme?.lowercased() == "https" && host(of: url)?.hasSuffix(".ts.net") == true
    }

    static func hasPublicHost(_ url: URL) -> Bool {
        guard let host = host(of: url) else { return false }
        if let address = address(host) { return isPublic(address) }
        return host != "localhost" && ![".localhost", ".local", ".internal"].contains { host.hasSuffix($0) }
    }

    static func resolvesPublicHost(_ url: URL) async -> Bool {
        guard hasPublicHost(url), let host = host(of: url) else { return false }
        let addresses = await resolve(host)
        return !addresses.isEmpty && addresses.allSatisfy(isPublic)
    }

    static func reachedPublicAddresses(_ metrics: URLSessionTaskMetrics) -> Bool {
        metrics.transactionMetrics.allSatisfy { transaction in
            guard transaction.resourceFetchType == .networkLoad, !transaction.isProxyConnection,
                  transaction.request.url.map(isServicesEndpoint) != true else { return true }
            return transaction.remoteAddress.flatMap(address).map(isPublic) == true
        }
    }

    private static func host(of url: URL) -> String? {
        var host = url.host?.lowercased().trimmingCharacters(in: CharacterSet(charactersIn: "[]")) ?? ""
        while host.hasSuffix(".") { host.removeLast() }
        return host.isEmpty ? nil : host
    }

    static func isSimulatorFixture(_ url: URL) -> Bool {
        #if DEBUG && targetEnvironment(simulator)
        return url.scheme?.lowercased() == "https" && host(of: url)?.hasSuffix(".localhost") == true
        #else
        return false
        #endif
    }

    private static func isServicesEndpoint(_ url: URL) -> Bool {
        #if DEBUG && targetEnvironment(simulator)
        guard let endpoint = SimEnv.servicesEndpoint, let requested = host(of: url),
              let endpointHost = host(of: endpoint), url.port == endpoint.port else { return false }
        return requested == endpointHost || [requested, endpointHost].allSatisfy { $0 == "127.0.0.1" || $0 == "localhost" }
        #else
        return false
        #endif
    }

    private static func address(_ literal: String) -> [UInt8]? {
        let literal = String(literal.prefix { $0 != "%" })
        var ipv4 = in_addr()
        if inet_aton(literal, &ipv4) == 1 { return ipv4Mapped + bytes(of: ipv4) }
        var ipv6 = in6_addr()
        return inet_pton(AF_INET6, literal, &ipv6) == 1 ? bytes(of: ipv6) : nil
    }

    private static func resolve(_ host: String) async -> [[UInt8]] {
        await withCheckedContinuation { continuation in
            DispatchQueue.global(qos: .userInitiated).async {
                var hints = addrinfo()
                hints.ai_family = AF_UNSPEC
                hints.ai_socktype = SOCK_STREAM
                var result: UnsafeMutablePointer<addrinfo>?
                guard getaddrinfo(host, nil, &hints, &result) == 0, let first = result else {
                    continuation.resume(returning: [])
                    return
                }
                defer { freeaddrinfo(first) }
                let addresses = sequence(first: first) { $0.pointee.ai_next }.compactMap { entry -> [UInt8]? in
                    switch entry.pointee.ai_family {
                    case AF_INET:
                        entry.pointee.ai_addr.withMemoryRebound(to: sockaddr_in.self, capacity: 1) {
                            ipv4Mapped + bytes(of: $0.pointee.sin_addr)
                        }
                    case AF_INET6:
                        entry.pointee.ai_addr.withMemoryRebound(to: sockaddr_in6.self, capacity: 1) {
                            bytes(of: $0.pointee.sin6_addr)
                        }
                    default: nil
                    }
                }
                continuation.resume(returning: addresses)
            }
        }
    }

    private static func bytes<Value>(of value: Value) -> [UInt8] {
        withUnsafeBytes(of: value) { Array($0) }
    }

    private static func isTailscale(_ bytes: [UInt8]) -> Bool {
        if Array(bytes.prefix(12)) == ipv4Mapped {
            let ipv4 = Array(bytes.suffix(4))
            return ipv4[0] == 100 && (64...127).contains(ipv4[1])
        }
        return Array(bytes.prefix(6)) == [0xfd, 0x7a, 0x11, 0x5c, 0xa1, 0xe0]
    }

    private static func isPublic(_ bytes: [UInt8]) -> Bool {
        let prefix = Array(bytes.prefix(12))
        if prefix == ipv4Mapped || prefix == nat64 { return isPublicIPv4(Array(bytes.suffix(4))) }
        if prefix.allSatisfy({ $0 == 0 }) { return false }
        if bytes[0] == 0x20 && bytes[1] == 0x02 { return isPublicIPv4(Array(bytes[2..<6])) }
        if bytes[0] == 0xff || bytes[0] & 0xfe == 0xfc { return false }
        return !(bytes[0] == 0xfe && bytes[1] & 0x80 == 0x80)
    }

    private static func isPublicIPv4(_ bytes: [UInt8]) -> Bool {
        let first = bytes[0]
        let second = bytes[1]
        if first == 0 || first == 10 || first == 127 || first >= 224 { return false }
        if first == 100 && (64...127).contains(second) { return false }
        if first == 169 && second == 254 { return false }
        if first == 172 && (16...31).contains(second) { return false }
        if first == 192 && (second == 168 || second == 0 && bytes[2] == 0) { return false }
        if first == 198 && (second == 18 || second == 19) { return false }
        return true
    }
}

nonisolated private final class WebFetchSessionDelegate: NSObject, URLSessionTaskDelegate, @unchecked Sendable {
    private let redirects = Mutex(0)
    let reachedPublicAddresses: AsyncStream<Bool>
    private let collected: AsyncStream<Bool>.Continuation

    override init() {
        (reachedPublicAddresses, collected) = AsyncStream.makeStream(bufferingPolicy: .bufferingNewest(1))
        super.init()
    }

    func urlSession(
        _ session: URLSession,
        task: URLSessionTask,
        willPerformHTTPRedirection response: HTTPURLResponse,
        newRequest request: URLRequest,
        completionHandler: @escaping @Sendable (URLRequest?) -> Void
    ) {
        let allowed = redirects.withLock { count in
            count += 1
            return count <= 5
        }
        guard allowed, let url = request.url else { return completionHandler(nil) }
        Task { completionHandler(await WebFetchURLPolicy.allowsResolved(url) ? request : nil) }
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, didFinishCollecting metrics: URLSessionTaskMetrics) {
        collected.yield(WebFetchURLPolicy.reachedPublicAddresses(metrics))
        collected.finish()
    }

    func urlSession(
        _ session: URLSession,
        task: URLSessionTask,
        didReceive challenge: URLAuthenticationChallenge
    ) async -> (URLSession.AuthChallengeDisposition, URLCredential?) {
        (
            challenge.protectionSpace.authenticationMethod == NSURLAuthenticationMethodServerTrust
                ? .performDefaultHandling : .cancelAuthenticationChallenge,
            nil
        )
    }
}

actor WebFetchClient {
    static let shared = WebFetchClient()
    static let maximumBytes = 10 * 1_024 * 1_024

    func fetch(_ request: WebFetchRequest) async throws -> WebFetchResponse {
        let correlation = String(UUID().uuidString.prefix(8))
        let started = Date()
        Log.webFetch.info("fetch start id=\(correlation) url=\(LogPrivacy.url(request.url.absoluteString))")
        do {
            let response = try await performFetch(request)
            let elapsed = Int(Date().timeIntervalSince(started) * 1_000)
            Log.webFetch.info("fetch result id=\(correlation) status=\(response.status) bytes=\(response.data.count) type=\(LogPrivacy.text(response.mimeType)) kind=\(response.kind.rawValue) ms=\(elapsed)")
            return response
        } catch {
            let elapsed = Int(Date().timeIntervalSince(started) * 1_000)
            Log.webFetch.error("fetch failed id=\(correlation) ms=\(elapsed)", error: error)
            throw error
        }
    }

    private func performFetch(_ request: WebFetchRequest) async throws -> WebFetchResponse {
        guard await WebFetchURLPolicy.allowsResolved(request.url) else { throw WebFetchError.privateAddress }
        let delegate = WebFetchSessionDelegate()
        let configuration = URLSessionConfiguration.ephemeral
        configuration.httpCookieAcceptPolicy = .never
        configuration.httpShouldSetCookies = false
        configuration.requestCachePolicy = .reloadIgnoringLocalAndRemoteCacheData
        configuration.urlCache = nil
        configuration.timeoutIntervalForRequest = 20
        configuration.timeoutIntervalForResource = 20
        let session = URLSession(configuration: configuration, delegate: delegate, delegateQueue: nil)
        defer { session.invalidateAndCancel() }

        var urlRequest = URLRequest(url: request.url)
        urlRequest.httpMethod = "GET"
        urlRequest.setValue("*/*", forHTTPHeaderField: "Accept")
        let (bytes, rawResponse) = try await session.bytes(for: urlRequest)
        guard let response = rawResponse as? HTTPURLResponse,
              let finalURL = response.url,
              WebFetchURLPolicy.allows(finalURL) else { throw WebFetchError.invalidResponse }
        if (300...399).contains(response.statusCode) { throw WebFetchError.tooManyRedirects }
        if response.expectedContentLength > Self.maximumBytes { throw WebFetchError.responseTooLarge }
        var data = Data()
        data.reserveCapacity(max(0, min(Int(response.expectedContentLength), Self.maximumBytes)))
        for try await byte in bytes {
            guard data.count < Self.maximumBytes else { throw WebFetchError.responseTooLarge }
            data.append(byte)
        }
        guard await delegate.reachedPublicAddresses.first(where: { _ in true }) == true else {
            throw WebFetchError.privateAddress
        }
        var headers: [String: String] = [:]
        for (key, value) in response.allHeaderFields {
            let name = String(describing: key).lowercased()
            guard name != "set-cookie" && name != "set-cookie2" else { continue }
            headers[name] = String(describing: value)
        }
        return WebFetchResponse(
            requestedURL: request.url,
            url: finalURL,
            status: response.statusCode,
            statusText: WebFetchStatus.text(response.statusCode),
            headers: headers,
            data: data
        )
    }
}

nonisolated enum WebFetchStatus {
    static func text(_ status: Int) -> String {
        switch status {
        case 100: "Continue"
        case 101: "Switching Protocols"
        case 200: "OK"
        case 201: "Created"
        case 202: "Accepted"
        case 204: "No Content"
        case 206: "Partial Content"
        case 300: "Multiple Choices"
        case 301: "Moved Permanently"
        case 302: "Found"
        case 303: "See Other"
        case 304: "Not Modified"
        case 307: "Temporary Redirect"
        case 308: "Permanent Redirect"
        case 400: "Bad Request"
        case 401: "Unauthorized"
        case 403: "Forbidden"
        case 404: "Not Found"
        case 405: "Method Not Allowed"
        case 408: "Request Timeout"
        case 409: "Conflict"
        case 410: "Gone"
        case 413: "Content Too Large"
        case 415: "Unsupported Media Type"
        case 422: "Unprocessable Content"
        case 429: "Too Many Requests"
        case 500: "Internal Server Error"
        case 501: "Not Implemented"
        case 502: "Bad Gateway"
        case 503: "Service Unavailable"
        case 504: "Gateway Timeout"
        default: ""
        }
    }
}

nonisolated enum WebAttachmentFactory {
    static func make(response: WebFetchResponse, filename requestedName: String?) throws -> TransientAttachment {
        let declared = response.mimeType
        let detected = try inspectImage(response.data)
        let kind: TransientAttachment.Kind
        let mimeType: String
        let data: Data
        if declared.hasPrefix("image/") {
            guard let detected else {
                if declared == "image/svg+xml" { throw WebAttachmentError.unsupportedImage(declared) }
                throw WebAttachmentError.invalidImage
            }
            guard sameImageType(declared, detected.mimeType) else {
                throw WebAttachmentError.contentTypeMismatch(declared, detected.mimeType)
            }
            let prepared = try prepareImage(response.data)
            kind = .image
            mimeType = prepared.mimeType
            data = prepared.data
        } else if declared == "application/pdf" {
            try validatePDF(response.data)
            kind = .pdf
            mimeType = declared
            data = response.data
        } else if declared == "application/octet-stream", detected != nil {
            let prepared = try prepareImage(response.data)
            kind = .image
            mimeType = prepared.mimeType
            data = prepared.data
        } else if declared == "application/octet-stream", response.data.starts(with: Data("%PDF-".utf8)) {
            try validatePDF(response.data)
            kind = .pdf
            mimeType = "application/pdf"
            data = response.data
        } else if isText(declared) {
            guard String(data: response.data, encoding: .utf8) != nil else { throw WebAttachmentError.invalidText }
            kind = .text
            mimeType = declared
            data = response.data
        } else {
            kind = .file
            mimeType = declared
            data = response.data
        }
        let suggestedName = requestedName.map(FileStore.sanitizedFilename)
            ?? WebFetchFilename.make(url: response.url, mimeType: mimeType)
        let filename = kind == .image
            ? PreparedImage(data: data, mimeType: mimeType, fileExtension: mimeType == "image/png" ? "png" : "jpg")
                .filename(from: suggestedName)
            : suggestedName
        return TransientAttachment(kind: kind, mimeType: mimeType, displayName: filename, data: data)
    }

    static func make(data: Data, filename: String, mimeType: String) throws -> TransientAttachment {
        guard data.count <= WebFetchClient.maximumBytes else { throw WebAttachmentError.tooLarge }
        let url = URL(fileURLWithPath: filename)
        let response = WebFetchResponse(requestedURL: url, url: url, status: 200, statusText: "ok",
                                       headers: ["content-type": mimeType], data: data)
        return try make(response: response, filename: filename)
    }

    private static func inspectImage(_ data: Data) throws -> ImagePreparer.Inspection? {
        do {
            return try ImagePreparer.inspect(data)
        } catch ImagePreparationError.invalid {
            return nil
        } catch ImagePreparationError.tooLarge {
            throw WebAttachmentError.imageTooLarge
        } catch {
            throw WebAttachmentError.invalidImage
        }
    }

    private static func prepareImage(_ data: Data) throws -> PreparedImage {
        do {
            return try ImagePreparer.prepare(data)
        } catch ImagePreparationError.tooLarge {
            throw WebAttachmentError.imageTooLarge
        } catch {
            throw WebAttachmentError.invalidImage
        }
    }

    private static func validatePDF(_ data: Data) throws {
        do {
            _ = try PDFPreparer.prepareFile(data)
        } catch {
            throw WebAttachmentError.invalidPDF
        }
    }

    private static func sameImageType(_ lhs: String, _ rhs: String) -> Bool {
        let aliases = ["image/jpg": "image/jpeg", "image/heif": "image/heic"]
        return (aliases[lhs] ?? lhs) == (aliases[rhs] ?? rhs)
    }

    private static func isText(_ type: String) -> Bool {
        type.hasPrefix("text/") || type == "application/json" || type.hasSuffix("+json")
            || type == "application/xml" || type.hasSuffix("+xml") || type == "application/javascript"
    }
}

nonisolated enum WebFetchFilename {
    static func make(url: URL, mimeType: String) -> String {
        let raw = url.lastPathComponent.removingPercentEncoding ?? url.lastPathComponent
        let safe = raw.replacingOccurrences(of: "[^A-Za-z0-9._-]", with: "-", options: .regularExpression)
        let type = UTType(mimeType: mimeType)
        let ext = type?.preferredFilenameExtension ?? "bin"
        guard safe.rangeOfCharacter(from: .alphanumerics) != nil else { return "web-response.\(ext)" }
        let bounded = String(safe.prefix(120))
        if let existing = UTType(filenameExtension: URL(fileURLWithPath: bounded).pathExtension),
           let type, existing.conforms(to: type) { return bounded }
        return "\(bounded).\(ext)"
    }
}

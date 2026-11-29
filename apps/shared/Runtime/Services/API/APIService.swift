import Foundation

nonisolated final class APIServiceHTTP: NSObject, URLSessionTaskDelegate, Sendable {
    struct Response: Sendable {
        let status: Int
        let data: Data
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
                    newRequest request: URLRequest, completionHandler: @escaping @Sendable (URLRequest?) -> Void) {
        completionHandler(nil)
    }

    @concurrent
    static func send(_ request: URLRequest, maximumBytes: Int = 2_000_000) async throws -> Response {
        let configuration = URLSessionConfiguration.ephemeral
        configuration.httpCookieStorage = nil
        configuration.urlCredentialStorage = nil
        configuration.timeoutIntervalForRequest = 30
        configuration.timeoutIntervalForResource = 45
        let session = URLSession(configuration: configuration, delegate: APIServiceHTTP(), delegateQueue: nil)
        defer { session.invalidateAndCancel() }
        do {
            let (bytes, response) = try await session.bytes(for: request)
            guard let response = response as? HTTPURLResponse else { throw APIServiceError.invalidResponse }
            var data = Data()
            for try await byte in bytes {
                guard data.count < maximumBytes else { throw APIServiceError.responseTooLarge }
                data.append(byte)
            }
            return Response(status: response.statusCode, data: data)
        } catch is CancellationError {
            throw CancellationError()
        } catch let error as APIServiceError {
            throw error
        } catch {
            if Task.isCancelled { throw CancellationError() }
            let failure = error as NSError
            Log.service.error("APIServiceHTTP.transport failed domain=\(failure.domain) code=\(failure.code)")
            throw error
        }
    }
}

@MainActor
final class APIService {
    let authorization: APIServiceAuthorization
    var definition: ServiceDefinition
    private let runtime = VirtualMachine()
    var source: Service.Resolved?

    init(definition: ServiceDefinition) throws {
        self.definition = definition
        authorization = try APIServiceAuthorization(definition: definition)
    }

    var detailCapabilities: ServiceDetailCapabilities {
        ServiceDetailCapabilities(authentication: .service, attachmentData: .remote, showsDomain: true,
            supportsPageInspection: false, supportsWebsiteDataManagement: false,
            supportsFolderAccess: false, supportsRemoteManagement: false)
    }

    func invoke(service: Service, actionID: String, args: JSONValue, secrets: SecretAttempt? = nil,
                approve: @MainActor (String, Any?) async -> Bool) async -> Result<JSONValue, Error> {
        let name = definition.qualifiedActionName(actionID)
        do {
            try await service.manager.requireInvocationAccess(for: service)
            guard let action = definition.action(actionID), let input = action.inputSchema,
                  let output = action.outputSchema else { throw Service.InvokeError.unknown(name) }
            let violations = JSONSchemaValidator.validate(args, against: input, definitions: definition.definitions,
                                                          allowingSecretReferences: secrets != nil)
            guard violations.isEmpty else { throw Service.InvokeError.invalidInput(name, violations) }
            guard await approve(name, args.toAny()) else { throw Service.InvokeError.denied(name) }
            try Task.checkCancellation()
            try await service.manager.requireInvocationAccess(for: service)
            if action.requireAuth && !authorization.isConfigured { throw APIServiceError.authorizationRequired }
            if source == nil, let fetched = await service.manager.fetch(domain: definition.domain) {
                source = Service.Resolved(actions: fetched.actions)
            }
            guard let source else {
                throw Service.InvokeError.invalidContract(name)
            }
            let script = Self.installer + "\n" + source.actions + "\n"
                + "return await __invokeAPI(\(JSONValue.string(actionID).jsonString()), \(args.jsonString()), \(JSONValue.array(definition.actions.map { .string($0.id) }).jsonString()));"
            let result = try await runtime.runAPI(source: script) { [self] args in
                if let reference = args.objectValue?["$retrieve"] {
                    guard let secrets else { throw SecretAttemptError.notPassed }
                    return try await secrets.retrieve(reference, caller: definition.actionNamespace, host: nil)
                }
                do {
                    try await service.manager.requireInvocationAccess(for: service)
                    return try await request(args, authenticated: action.requireAuth, allowsMutation: action.requireApproval, secrets: secrets)
                } catch APIServiceError.authorizationRequired {
                    service.setAuth(.observed(Service.AuthObservation(value: .signedOut, observedAt: Date())))
                    throw APIServiceError.authorizationRequired
                }
            }
            let value = secrets.map { $0.redact(result.value ?? .null) } ?? result.value ?? .null
            let outputErrors = JSONSchemaValidator.validate(value, against: output, definitions: definition.definitions)
            guard outputErrors.isEmpty else { throw Service.InvokeError.invalidOutput(name, outputErrors) }
            if action.requireAuth {
                service.setAuth(.observed(Service.AuthObservation(value: .signedIn, observedAt: Date())))
            }
            Log.service.info("APIService.invoke done service=\(definition.domain) action=\(actionID)")
            return .success(value)
        } catch {
            if let error = error as? APIServiceError, case .authorizationRequired = error {
                service.setAuth(.observed(Service.AuthObservation(value: .signedOut, observedAt: Date())))
            }
            Log.service.error("APIService.invoke failed service=\(definition.domain) action=\(actionID)")
            return .failure(error)
        }
    }

    func request(_ args: JSONValue, authenticated: Bool, allowsMutation: Bool, secrets: SecretAttempt? = nil) async throws -> JSONValue {
        guard var raw = args.objectValue else { throw APIServiceError.invalidRequest }
        var referencedHeaders = Set<String>()
        var resolvedParts: [String] = []
        for (name, value) in raw["headers"]?.objectValue ?? [:] where SecretReference(value) != nil {
            referencedHeaders.insert(name.lowercased())
        }
        for part in ["headers", "query", "json"] {
            guard let value = raw[part], !SecretReference.collect(value).isEmpty else { continue }
            guard let secrets else { throw SecretAttemptError.notPassed }
            raw[part] = try await secrets.substitute(value, caller: definition.actionNamespace)
            resolvedParts.append(part)
        }
        guard let path = raw["path"]?.stringValue,
              let base = definition.baseURL, let url = URL(string: path, relativeTo: base)?.absoluteURL,
              url.scheme == base.scheme, url.host == base.host, url.port == base.port,
              url.user == nil, url.password == nil, url.fragment == nil,
              !url.path.replacingOccurrences(of: "\\", with: "/").split(separator: "/").contains(".."),
              url.standardized.path.hasPrefix(base.path.hasSuffix("/") ? base.path : base.path + "/") else {
            throw APIServiceError.destinationDenied
        }
        let method = raw["method"]?.stringValue?.uppercased() ?? "GET"
        guard ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"].contains(method) else { throw APIServiceError.invalidRequest }
        guard allowsMutation || ["GET", "HEAD"].contains(method) else { throw APIServiceError.mutationDenied }
        guard var components = URLComponents(url: url, resolvingAgainstBaseURL: false) else { throw APIServiceError.invalidRequest }
        if let query = raw["query"]?.objectValue {
            components.queryItems = (components.queryItems ?? []) + query.sorted { $0.key < $1.key }.compactMap { key, value in
                guard value != .null else { return nil }
                return URLQueryItem(name: key, value: value.stringValue ?? value.jsonString())
            }
        }
        guard let destination = components.url else { throw APIServiceError.invalidRequest }
        var request = URLRequest(url: destination)
        request.httpMethod = method
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        if let value = raw["headers"] {
            guard let headers = value.objectValue else { throw APIServiceError.invalidRequest }
            var reserved: Set<String> = ["authorization", "proxy-authorization", "cookie", "set-cookie", "host",
                "content-type", "content-length", "transfer-encoding", "connection", "keep-alive", "te", "trailer",
                "upgrade", "proxy-connection", "accept-encoding", "www-authenticate", "proxy-authenticate"]
            if case .apiKey(let location, let name) = authorization.auth, location == "header" {
                reserved.insert(name.lowercased())
            }
            let allowed = CharacterSet(charactersIn: "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789!#$%&'*+-.^_`|~")
            var names = Set<String>()
            for (name, value) in headers {
                let normalized = name.lowercased()
                guard !name.isEmpty, name.unicodeScalars.allSatisfy(allowed.contains),
                      !reserved.contains(normalized) || normalized == "authorization" && referencedHeaders.contains(normalized),
                      names.insert(normalized).inserted,
                      let value = value.stringValue,
                      value.unicodeScalars.allSatisfy({ $0.value == 9 || $0.value >= 32 && $0.value != 127 }) else {
                    throw APIServiceError.invalidRequest
                }
                request.setValue(value, forHTTPHeaderField: name)
            }
        }
        if let json = raw["json"] {
            guard !["GET", "HEAD"].contains(method) else { throw APIServiceError.invalidRequest }
            request.httpBody = try await json.encoded()
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        }
        guard await WebFetchURLPolicy.allowsResolved(destination) else { throw APIServiceError.destinationDenied }
        if authenticated { request = try await authorization.prepare(request) }
        if !resolvedParts.isEmpty {
            Log.service.info("APIService.request service=\(definition.domain) resolvedSecrets=\(resolvedParts.joined(separator: ","))")
        }
        let response = try await APIServiceHTTP.send(request)
        Log.service.info("APIService.request service=\(definition.domain) method=\(method) status=\(response.status) bytes=\(response.data.count)")
        if response.status == 401, authenticated {
            authorization.rejectCredential()
            throw APIServiceError.authorizationRequired
        }
        guard (200..<300).contains(response.status) else {
            throw APIServiceError.http(response.status, body: String(decoding: response.data.prefix(2048), as: UTF8.self))
        }
        if response.data.isEmpty { return .null }
        guard let value = try? await JSONValue.decode(response.data) else { throw APIServiceError.invalidResponse }
        return value
    }

    private static let installer = #"""
    const __handlers = new Map();
    let __installed = false;
    let __context = Object.freeze({});
    const window = Object.freeze({ ox: Object.freeze({ install(install, ...extra) {
      if (typeof install !== 'function' || extra.length) throw new Error('window.ox.install takes only the installer');
      if (__installed) throw new Error('Invalid API installer');
      __installed = true;
      const action = (name, handler) => {
        if (typeof name !== 'string' || __handlers.has(name) || typeof handler?.invoke !== 'function') throw new Error('Invalid API action');
        __handlers.set(name, handler.invoke);
      };
      const request = args => __apiRequest(args);
      __context = Object.freeze({ secret: ref => __apiRequest({ $retrieve: ref }) });
      const api = new Proxy(Object.freeze({ action, request }), {
        get(target, name) {
          if (name in target) return target[name];
          throw new Error(`service installer does not provide ${String(name)}`);
        }
      });
      const result = install(api);
      if (result?.then) throw new Error('API installer must be synchronous');
    } }) });
    const __invokeAPI = async (name, args, declared) => {
      if (!__installed || declared.length !== __handlers.size || declared.some(id => !__handlers.has(id))) throw new Error('API action registration mismatch');
      return await __handlers.get(name)(args, __context);
    };
    """#
}

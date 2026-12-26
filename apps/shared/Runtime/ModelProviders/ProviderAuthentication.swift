import Foundation
import CryptoKit

nonisolated extension ProviderDefinition {
    var credentialID: String {
        if auth.kind == .custom { return id }
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.sortedKeys]
        let data = (try? encoder.encode(auth)) ?? Data()
        let destination = Data(url.absoluteString.utf8) + data
        let digest = SHA256.hash(data: destination).map { String(format: "%02x", $0) }.joined()
        return "provider:\(id):\(digest)"
    }
}

nonisolated struct ProviderRequestAuthentication: OpenAITransportAuth {
    let definition: ProviderDefinition
    let account: ProviderOAuthAccount?

    var canRefresh: Bool { account != nil }

    func headers(forceRefresh: Bool = false) async throws -> [String: String] {
        var headers = definition.options?.headers ?? [:]
        let credential: String?
        if let account, account.isSignedIn {
            credential = try await account.accessToken(forceRefresh: forceRefresh)
        } else {
            credential = Credentials.key(for: definition.credentialID)
        }
        switch definition.auth.kind {
        case .none: break
        case .bearer, .oauth:
            if let credential { headers["Authorization"] = "Bearer \(credential)" }
            else if definition.auth.requiresCredential { throw OpenAIAuthError.missingAPIKey(definition.id) }
        case .apiKey:
            if let credential { headers[definition.auth.header ?? "x-api-key"] = credential }
            else if definition.auth.requiresCredential { throw OpenAIAuthError.missingAPIKey(definition.id) }
        case .custom:
            throw RuntimeError.bridge("Custom authentication requires its registered adapter")
        }
        return headers
    }

    func resolve(forceRefresh: Bool) async throws -> OpenAIEndpoint {
        let path: String
        switch definition.api {
        case .openAIChatCompletions: path = "chat/completions"
        case .openAIResponses: path = "responses"
        default: throw RuntimeError.bridge("Unsupported OpenAI transport: \(definition.api.rawValue)")
        }
        return OpenAIEndpoint(url: definition.url.appendingPathComponent(path), headers: try await headers(forceRefresh: forceRefresh))
    }
}

nonisolated final class ProviderOAuthAccount: SubscriptionAccount, @unchecked Sendable {
    struct Tokens: Codable, Sendable {
        var accessToken: String
        var refreshToken: String?
        var idToken: String?
        var expiresAt: Date?
    }

    let definition: ProviderDefinition
    private let store: SubscriptionTokenStore<Tokens>

    init(_ definition: ProviderDefinition) {
        self.definition = definition
        store = SubscriptionTokenStore(key: ManagedOAuthAccount.modelProvider(definition.credentialID))
    }

    var providerName: String { definition.name }
    var isSignedIn: Bool { store.current() != nil }
    var planLabel: String? { nil }
    var policyNotice: String? { nil }
    var accountLabel: String? { store.current()?.idToken.flatMap(OAuthSupport.jwtClaims)?["email"] as? String }

    func accessToken(forceRefresh: Bool) async throws -> String {
        guard let cached = store.current() else { throw RuntimeError.bridge("Not authenticated with \(providerName)") }
        guard forceRefresh || cached.expiresAt.map({ $0 <= Date().addingTimeInterval(60) }) ?? false else { return cached.accessToken }
        guard let tokens = store.reloaded() else { throw RuntimeError.bridge("Not authenticated with \(providerName)") }
        let expiring = tokens.expiresAt.map { $0 <= Date().addingTimeInterval(60) } ?? false
        if tokens.accessToken != cached.accessToken, !expiring { return tokens.accessToken }
        guard let refreshToken = tokens.refreshToken, !refreshToken.isEmpty else {
            if expiring || forceRefresh { throw RuntimeError.bridge("Authentication expired; reconnect to \(providerName)") }
            return tokens.accessToken
        }
        let refresh = store.refreshTask(source: refreshToken) { [self] in
            let response = try await post(definition.auth.tokenURL!, fields: [
                "grant_type": "refresh_token",
                "refresh_token": refreshToken,
                "client_id": definition.auth.clientID!,
            ])
            return try decodeTokens(response, previous: tokens)
        }
        do {
            let refreshed = try await refresh.task.value
            try Task.checkCancellation()
            _ = store.install(refreshed, from: refresh)
            guard let current = store.current() else { throw RuntimeError.bridge("Authentication was cleared") }
            return current.accessToken
        } catch {
            store.clear(refresh)
            throw error
        }
    }

    @MainActor func login(using presenter: SubscriptionAuthorizationPresenter) async throws -> Bool {
        let generation = store.beginLogin()
        let tokens: Tokens?
        switch definition.auth.flow {
        case .authorizationCode:
            tokens = try await authorize(using: presenter)
        case .deviceCode:
            let result = try await requestDeviceGrant()
            let poll = Task { try await self.pollDeviceGrant(result, generation: generation) }
            let completed = await presenter.device(result.verificationURL, result.userCode) { try await poll.value }
            poll.cancel()
            if !completed { store.cancelLogin(expectedGeneration: generation) }
            return completed && isSignedIn
        case nil:
            throw RuntimeError.bridge("Missing OAuth flow")
        }
        guard let tokens else { return false }
        try Task.checkCancellation()
        return store.persist(tokens, expectedGeneration: generation)
    }

    @MainActor func signOut() { store.persist(nil) }

    @MainActor private func authorize(using presenter: SubscriptionAuthorizationPresenter) async throws -> Tokens? {
        let auth = definition.auth
        let pkce = OAuthSupport.makePKCE()
        let state = UUID().uuidString
        var components = URLComponents(url: auth.authorizeURL!, resolvingAgainstBaseURL: false)!
        var parameters = auth.authorizeParams ?? [:]
        parameters.merge([
            "response_type": "code", "client_id": auth.clientID!, "redirect_uri": auth.redirectURI!,
            "scope": (auth.scopes ?? []).joined(separator: " "), "state": state,
            "code_challenge": pkce.challenge, "code_challenge_method": "S256",
        ]) { _, value in value }
        components.queryItems = parameters.sorted { $0.key < $1.key }.map { URLQueryItem(name: $0.key, value: $0.value) }
        guard let callback = await presenter.oauth(components.url!, auth.redirectURI!) else { return nil }
        guard Self.matchesCallback(callback, expected: auth.redirectURI!),
              OAuthSupport.queryValue("state", in: callback) == state,
              let code = OAuthSupport.queryValue("code", in: callback), !code.isEmpty else {
            throw RuntimeError.bridge("OAuth returned an invalid callback")
        }
        var fields = [
            "grant_type": "authorization_code", "code": code, "client_id": auth.clientID!,
            "redirect_uri": auth.redirectURI!, "code_verifier": pkce.verifier,
        ]
        if definition.id == "claude-subscription" { fields["state"] = state }
        let response = try await post(auth.tokenURL!, fields: fields)
        return try decodeTokens(response)
    }

    private struct DeviceGrant: Sendable {
        let deviceCode: String
        let userCode: String
        let verificationURL: URL
        let interval: TimeInterval
        let expiresAt: Date
    }

    private func requestDeviceGrant() async throws -> DeviceGrant {
        var fields = ["client_id": definition.auth.clientID!]
        if let scopes = definition.auth.scopes, !scopes.isEmpty { fields["scope"] = scopes.joined(separator: " ") }
        let response = try await post(definition.auth.deviceAuthorizationURL!, fields: fields)
        guard let code = response["device_code"]?.stringValue, !code.isEmpty,
              let userCode = response["user_code"]?.stringValue, !userCode.isEmpty,
              let uri = response["verification_uri"]?.stringValue,
              let url = URL(string: uri),
              let expires = response["expires_in"]?.doubleValue, expires > 0 else {
            throw RuntimeError.bridge("OAuth returned an invalid device authorization")
        }
        try ProviderDefinition.validateURL(url, field: "verification_uri", allowHTTP: false)
        let verificationURL: URL
        if let complete = response["verification_uri_complete"]?.stringValue {
            guard let completeURL = URL(string: complete) else {
                throw RuntimeError.bridge("OAuth returned an invalid complete verification URL")
            }
            try ProviderDefinition.validateURL(completeURL, field: "verification_uri_complete", allowHTTP: false)
            verificationURL = completeURL
        } else {
            verificationURL = url
        }
        return DeviceGrant(deviceCode: code, userCode: userCode, verificationURL: verificationURL,
                           interval: max(response["interval"]?.doubleValue ?? 5, 1), expiresAt: Date().addingTimeInterval(expires))
    }

    private func pollDeviceGrant(_ grant: DeviceGrant, generation: UInt64) async throws -> Bool {
        var interval = grant.interval
        while Date() < grant.expiresAt {
            try await Task.sleep(for: .seconds(interval))
            let response = try await post(definition.auth.tokenURL!, fields: [
                "client_id": definition.auth.clientID!, "device_code": grant.deviceCode,
                "grant_type": "urn:ietf:params:oauth:grant-type:device_code",
            ], allowOAuthError: true)
            switch response["error"]?.stringValue {
            case "authorization_pending": continue
            case "slow_down": interval += 5
            case "access_denied", "expired_token": throw RuntimeError.bridge("OAuth device authorization ended without authorization")
            case .some: throw RuntimeError.bridge("OAuth device authorization failed")
            case nil:
                let tokens = try decodeTokens(response)
                try Task.checkCancellation()
                return store.persist(tokens, expectedGeneration: generation)
            }
        }
        throw RuntimeError.bridge("OAuth device authorization expired")
    }

    private func post(_ url: URL, fields: [String: String], allowOAuthError: Bool = false) async throws -> [String: JSONValue] {
        var request = URLRequest(url: url)
        request.httpMethod = "POST"
        request.timeoutInterval = 30
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        switch definition.auth.requestEncoding ?? .form {
        case .form:
            request.setValue("application/x-www-form-urlencoded", forHTTPHeaderField: "Content-Type")
            request.httpBody = OAuthSupport.formEncoded(fields)
        case .json:
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
            request.httpBody = try JSONEncoder().encode(fields)
        }
        let (data, response) = try await URLSession.shared.data(for: request)
        let status = (response as? HTTPURLResponse)?.statusCode ?? -1
        let object = try? JSONDecoder().decode([String: JSONValue].self, from: data)
        let errorCode = object?["error"]?.stringValue ?? "none"
        let loggedError = ["none", "authorization_pending", "slow_down", "access_denied", "expired_token", "invalid_client", "invalid_grant", "invalid_request", "unauthorized_client", "unsupported_grant_type", "invalid_scope"].contains(errorCode) ? errorCode : "unrecognized_error"
        Log.network.info("ProviderOAuth exchange provider=\(definition.id) status=\(status) error=\(loggedError)")
        guard let object,
              (200..<300).contains(status) || allowOAuthError && status == 400 && object["error"] != nil else {
            throw RuntimeError.bridge("OAuth endpoint returned HTTP \(status)")
        }
        return object
    }

    private func decodeTokens(_ response: [String: JSONValue], previous: Tokens? = nil) throws -> Tokens {
        guard let access = response["access_token"]?.stringValue, !access.isEmpty,
              (response["token_type"]?.stringValue?.lowercased() ?? "bearer") == "bearer" else {
            throw RuntimeError.bridge("OAuth returned an invalid bearer-token response")
        }
        let expires = response["expires_in"]?.doubleValue
        guard expires.map({ $0 > 0 }) ?? true else { throw RuntimeError.bridge("OAuth returned an invalid token expiry") }
        return Tokens(accessToken: access, refreshToken: response["refresh_token"]?.stringValue ?? previous?.refreshToken,
                      idToken: response["id_token"]?.stringValue ?? previous?.idToken,
                      expiresAt: expires.map { Date().addingTimeInterval($0) })
    }

    static func matchesCallback(_ callback: URL, expected: String) -> Bool {
        guard let actual = URLComponents(url: callback, resolvingAgainstBaseURL: false),
              let target = URLComponents(string: expected) else { return false }
        return actual.scheme == target.scheme && actual.host == target.host && actual.port == target.port && actual.path == target.path
            && actual.user == nil && actual.password == nil && actual.fragment == nil
    }
}

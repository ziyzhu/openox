import Foundation

nonisolated final class XAISubscriptionAccount: SubscriptionAccount, @unchecked Sendable {
    static let shared = XAISubscriptionAccount()

    private static let refreshSkew: TimeInterval = 2 * 60
    private let store = SubscriptionTokenStore<XAITokens>(key: ManagedOAuthAccount.modelProvider("xai"))

    let providerName = "xAI"

    var isSignedIn: Bool { store.current() != nil }
    var planLabel: String? { isSignedIn ? "SuperGrok" : nil }
    var accountLabel: String? { store.current().flatMap(XAIOAuth.email(from:)) }

    func validToken(forceRefresh: Bool = false) async throws -> String {
        guard let cached = store.current() else { throw XAIError(message: "Not logged in to xAI") }
        guard forceRefresh || cached.expiresAt <= Date().addingTimeInterval(Self.refreshSkew), !cached.refreshToken.isEmpty else { return cached.accessToken }
        guard let tokens = store.reloaded() else { throw XAIError(message: "Not logged in to xAI") }
        let renewed = tokens.accessToken != cached.accessToken && tokens.expiresAt > Date().addingTimeInterval(Self.refreshSkew)
        guard !renewed, !tokens.refreshToken.isEmpty else { return tokens.accessToken }
        return try await refresh(tokens, forceRefresh: forceRefresh)
    }

    private func refresh(_ tokens: XAITokens, forceRefresh: Bool) async throws -> String {
        let refresh = store.refreshTask(source: tokens.refreshToken) { try await XAIOAuth.refresh(tokens) }
        Log.network.info("XAIAccount.validToken refreshing force=\(forceRefresh) refresh=\(refresh.id.uuidString.prefix(8))")
        do {
            let refreshed = try await refresh.task.value
            let installed = store.install(refreshed, from: refresh)
            try Task.checkCancellation()
            if installed { return refreshed.accessToken }
            guard let latest = store.current() else { throw XAIError(message: "Not logged in to xAI") }
            return latest.accessToken
        } catch is CancellationError {
            throw CancellationError()
        } catch {
            store.clear(refresh)
            Log.network.error("XAIAccount.validToken refresh failed", error: error)
            if forceRefresh { throw error }
            guard let latest = store.current() else { throw XAIError(message: "Not logged in to xAI") }
            return latest.accessToken
        }
    }

    @MainActor func login(using presenter: SubscriptionAuthorizationPresenter) async throws -> Bool {
        let generation = store.beginLogin()
        let pkce = OAuthSupport.makePKCE()
        let state = UUID().uuidString
        let authorizeURL = XAIOAuth.authorizeURL(pkce: pkce, state: state, nonce: UUID().uuidString)
        guard let callback = await presenter.oauth(authorizeURL, XAIOAuth.redirectURI) else {
            Log.network.info("XAIAccount.login cancelled")
            return false
        }
        let code = OAuthSupport.queryValue("code", in: callback)
        let returnedState = OAuthSupport.queryValue("state", in: callback)
        guard let code, returnedState == state else {
            let callbackError = OAuthSupport.queryValue("error_description", in: callback)
                ?? OAuthSupport.queryValue("error", in: callback)
                ?? "xAI returned an invalid login response"
            Log.network.error("XAIAccount.login invalid callback stateMatch=\(returnedState == state) hasCode=\(code != nil) error=\(LogPrivacy.text(callbackError, limit: 2_048))")
            throw XAIError(message: callbackError)
        }
        do {
            let tokens = try await XAIOAuth.exchangeCode(code, verifier: pkce.verifier)
            guard store.persist(tokens, expectedGeneration: generation) else { return false }
            Log.network.info("XAIAccount.login success")
            return true
        } catch {
            Log.network.error("XAIAccount.login failed", error: error)
            throw error
        }
    }

    @MainActor func signOut() {
        store.persist(nil)
        Log.network.info("XAIAccount.signOut")
    }
}

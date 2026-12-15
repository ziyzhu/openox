import Foundation
import WebKit

extension ServiceOperations {
    enum WebLoginOutcome: String {
        case signedIn
        case cancelled
        case unverified
    }

    private static let automaticLoginSteps = 4

    func loginWebService(domain: String, pageID: String?, account: String?, purpose: String) async throws -> JSONValue? {
        let service = try await resolveService(domain)
        guard service.isWebService else {
            throw OxFunctionError(code: "invalid_argument", message: "ox.service.login signs in to websites; \(service.domain) is not a web service.",
                                  recovery: "Use the service's standard setup action: configureCredentials, authorize, or requestPermission.")
        }
        guard WebSessionContract.isEnabled(service.definition), let baseURL = service.definition.baseURL else {
            throw OxFunctionError(code: "unsupported", message: "\(service.domain) has no listSessions and login actions.",
                                  recovery: "Build them through Evolve, then call ox.service.login again.")
        }
        let args: JSONValue = .object(["domain": .string(service.domain), "pageId": pageID.map(JSONValue.string) ?? .null,
                                       "account": account.map(JSONValue.string) ?? .null])
        return try await recorded(Actions.serviceLogin, args, purpose: purpose) {
            try await requireApproval(Actions.serviceLogin, nil, args.toAny(), purpose, nil)
            try await attachServiceIfNeeded(service, purpose: purpose)
            let startURL = service.definition.action(WebSessionContract.loginAction)?.baseURL ?? baseURL
            let page = try await loginPage(pageID: pageID, baseURL: startURL, purpose: purpose)
            return try await runWebLogin(service: service, page: page, account: account, purpose: purpose)
        }
    }

    private func loginPage(pageID: String?, baseURL: URL, purpose: String) async throws -> BrowserSession {
        if let pageID { return try await native.livePage(pageID) }
        let opened = try await native.openBrowserPage(url: baseURL.absoluteString, networkContent: .omit)
        return try serviceManager.browserSessions.requirePage(opened.objectValue?["pageId"]?.stringValue ?? "", scopeID: native.id)
    }

    private func runWebLogin(service: Service, page: BrowserSession, account: String?, purpose: String) async throws -> JSONValue {
        if let sessions = try await currentSessions(service: service, page: page, purpose: purpose), !sessions.isEmpty {
            return loginOutcome(.signedIn, service: service, page: page, sessions: sessions, steps: 0, reason: "alreadySignedIn")
        }
        let saved = try savedAccount(service: service, requested: account)
        var steps = 0
        var lastScreen: String?
        if let saved {
            while steps < Self.automaticLoginSteps {
                guard let frameID = try await serviceFrame(service: service, page: page) else { break }
                let screen = try await screenSignature(service: service, page: page)
                if screen == lastScreen { break }
                lastScreen = screen
                do {
                    _ = try await invokeAction(service: service, actionID: WebSessionContract.loginAction,
                                               args: loginInput(service: service, account: saved), frameID: frameID, purpose: purpose)
                } catch let error as OxFunctionError where error.code == "permission_denied" {
                    throw error
                } catch {
                    Log.service.info("Service.login automatic stopped domain=\(service.domain) step=\(steps)", error: error)
                    break
                }
                steps += 1
                try await settle(page)
                if let sessions = try await currentSessions(service: service, page: page, purpose: purpose), !sessions.isEmpty {
                    return loginOutcome(.signedIn, service: service, page: page, sessions: sessions, steps: steps, reason: "automatic")
                }
            }
        }
        Log.service.info("Service.login handoff domain=\(service.domain) page=\(page.logLabel) savedAccount=\(saved != nil) steps=\(steps)")
        if service.owns(page), page.lastInvocation?.actionID != WebSessionContract.loginAction || page.lastInvocation?.domain != service.domain {
            page.lastInvocation = (UUID(), service.domain, WebSessionContract.loginAction, Date())
        }
        let presented = try await showBrowserPage(pageID: page.id.uuidString, purpose: purpose)
        guard presented.objectValue?["status"]?.stringValue == "completed" else {
            return loginOutcome(.cancelled, service: service, page: page, sessions: [], steps: steps, reason: "cancelled")
        }
        try await settle(page)
        let sessions = try await currentSessions(service: service, page: page, purpose: purpose) ?? []
        return loginOutcome(sessions.isEmpty ? .unverified : .signedIn, service: service, page: page, sessions: sessions, steps: steps,
                            reason: sessions.isEmpty ? "stillSignedOut" : "manual")
    }

    private func savedAccount(service: Service, requested: String?) throws -> String? {
        let accounts = try Secret.associatedEntries(namespace: service.definition.actionNamespace).filter { $0.type == .account }
        if let requested {
            guard accounts.contains(where: { $0.key == requested }) else {
                throw OxFunctionError(code: "invalid_argument", message: "Saved account \(requested) is not available to \(service.domain).",
                                      recovery: "Use a key from ox.service.inspect secrets, or omit account.")
            }
            return requested
        }
        let identities = Dictionary(grouping: accounts) { $0.displayName.lowercased() }
        guard identities.count == 1, let candidates = identities.values.first else { return nil }
        return (candidates.first { $0.serviceID == service.definition.actionNamespace } ?? candidates[0]).key
    }

    private func loginInput(service: Service, account: String) -> JSONValue {
        var input: [String: JSONValue] = ["account": .object([SecretReference.marker: .string(account)])]
        if let password = service.definition.manifest.objectValue?["auth"]?.arrayValue?.first(where: { $0.objectValue?["type"] == .string("password") }) {
            input["auth"] = password
        }
        return .object(input)
    }

    private func serviceFrame(service: Service, page: BrowserSession) async throws -> String? {
        let frames = try await page.discoverFrames()
        frames.forEach(page.observe)
        if let main = frames.first(where: \.isMainFrame), let host = URL(string: main.origin)?.host, service.isServiceHost(host) { return main.id }
        return frames.first { URL(string: $0.origin)?.host.map(service.isServiceHost) == true }?.id
    }

    private func screenSignature(service: Service, page: BrowserSession) async throws -> String {
        let observation = await loginResult(service: service, page: page)
        let document = observation.objectValue?["page"]?.objectValue?["document"] ?? .null
        return "\(page.page.url?.host ?? "")\(page.page.url?.path ?? "")|\(document.jsonString())"
    }

    private func settle(_ page: BrowserSession) async throws {
        try await Task.sleep(for: .milliseconds(800))
        try? await page.waitForNavigationReady(timeout: 10)
    }

    private func currentSessions(service: Service, page: BrowserSession, purpose: String) async throws -> [JSONValue]? {
        guard page.isOpen, let frameID = try await serviceFrame(service: service, page: page) else { return nil }
        do {
            return try await invokeAction(service: service, actionID: WebSessionContract.listAction, args: .object([:]),
                                          frameID: frameID, purpose: purpose)?.arrayValue
        } catch let error as OxFunctionError where error.code == "permission_denied" {
            throw error
        } catch {
            Log.service.info("Service.login sessions unavailable domain=\(service.domain)", error: error)
            return nil
        }
    }

    private func loginOutcome(_ outcome: WebLoginOutcome, service: Service, page: BrowserSession, sessions: [JSONValue],
                              steps: Int, reason: String) -> JSONValue {
        Log.service.info("Service.login outcome domain=\(service.domain) page=\(page.logLabel) status=\(outcome.rawValue) reason=\(reason) steps=\(steps) sessions=\(sessions.count)")
        return .object([
            "status": .string(outcome.rawValue),
            "reason": .string(reason),
            "pageId": .string(page.id.uuidString),
            "sessions": .array(sessions),
        ])
    }
}

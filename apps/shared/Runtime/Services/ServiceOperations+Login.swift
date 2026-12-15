import Foundation
import WebKit

extension ServiceOperations {
    func invokeLogin(service: Service, input: JSONValue, session: JSONValue?, pageURL: String?, secrets: SecretAttempt?,
                     approve: @escaping @MainActor (String, Any?) async -> Bool) async throws -> JSONValue {
        defer { secrets?.releaseRendering() }
        guard let action = await service.resolvedAction(WebSessionContract.loginAction, args: input, session: session,
                                                      pageURL: pageURL, scopeID: native.id) else { throw Service.EvalError.notReady }
        let page = try await service.openSessionPage(for: action)
        _ = try await serviceManager.actionScheduler.schedule(action, on: page, destination: action.baseURL) { $0 }
        for attempt in 0..<2 {
            let result = await service.invokeAction(WebSessionContract.loginAction, args: input, session: session, in: page,
                                                   secrets: secrets, scopeID: native.id, approve: approve)
            if let secrets, !secrets.awaitingApproval.isEmpty, attempt == 0 {
                guard await secrets.authorizePending() else { throw SecretAttemptError.denied }
                continue
            }
            _ = try result.get()
            break
        }
        let result = await loginResult(service: service, page: page)
        return secrets?.redact(result) ?? result
    }

    func loginResult(service: Service, page: BrowserSession) async -> JSONValue {
        var result: [String: JSONValue] = ["interaction": .string("automatic"), "authentication": .string("unverified")]
        for attempt in 0..<3 {
            do {
                try await page.waitForNavigationReady(timeout: 3)
                let generation = page.navigationGeneration
                let frames = try await page.discoverFrames()
                var document: JSONValue = .null
                if let host = page.page.url?.host, service.isServiceHost(host) {
                    let raw = try await service.evalOnce(page, BrowserPageState.script(selector: nil), timeout: 2)
                    let fields = raw.map(JSONValue.from)?.objectValue ?? [:]
                    document = .object([
                        "headings": .array(Array((fields["headings"]?.arrayValue ?? []).prefix(3))),
                        "messages": .array(Array((fields["messages"]?.arrayValue ?? []).prefix(3))),
                        "controls": .array(Array((fields["controls"]?.arrayValue ?? []).prefix(16)).map { control in
                            .object((control.objectValue ?? [:]).filter { ["type", "label", "disabled", "invalid"].contains($0.key) })
                        }),
                        "truncated": .bool(fields["truncated"] == .bool(true) || (fields["controls"]?.arrayValue?.count ?? 0) > 16
                            || (fields["headings"]?.arrayValue?.count ?? 0) > 3 || (fields["messages"]?.arrayValue?.count ?? 0) > 3),
                    ])
                }
                guard page.isOpen, page.navigationGeneration == generation, !page.page.isLoading else { throw Service.EvalError.contextInvalidated }
                result["page"] = .object([
                    "pageID": .string(page.id.uuidString),
                    "navigationGeneration": .int(generation),
                    "isLoading": .bool(page.page.isLoading),
                    "frames": page.frameMetadata(frames, services: serviceManager.services, attached: attachedDomains()),
                    "framesTruncated": .bool(page.omittedFrames > 0),
                    "document": document,
                ])
                break
            } catch Service.EvalError.contextInvalidated where attempt < 2 {
                continue
            } catch {
                Log.service.info("Service.login observation unavailable domain=\(service.domain)", error: error)
                break
            }
        }
        return .object(result)
    }

    enum RememberOutcome: String {
        case saved
        case declined
        case alreadySaved
        case noPassword
        case authUnknown
        case unavailable
    }

    func offerToRemember(_ captured: LoginCapture.Captured) async -> RememberOutcome {
        let service = captured.service
        guard let rememberSecret else { return .unavailable }
        let methods = Set((service.definition.manifest.objectValue?["auth"]?.arrayValue ?? []).compactMap { $0.objectValue?["type"]?.stringValue })
        guard captured.host != nil || methods.contains("password") else {
            let outcome: RememberOutcome = methods.isEmpty ? .authUnknown : .noPassword
            Log.service.info("Service.login remember skipped domain=\(service.domain) reason=\(outcome.rawValue)")
            return outcome
        }
        let site = ServiceWebsiteDataCoordinator.site(for: captured.host ?? service.domain)
        let owner = "web:\(site)"
        let siteEntries = ((try? Secret.entries()) ?? []).filter {
            $0.type == .account && $0.usePolicy == .reusable && $0.serviceID.map { Secret.sameWebSite($0, owner) } == true
        }
        let existing = siteEntries.first { (try? Secret.fields(key: $0.key))?["username"] == captured.values["username"] }
        if let existing, (try? Secret.fields(key: existing.key)) == captured.values {
            try? Secret.setAccess(key: existing.key, consumer: owner, policy: .allow)
            Log.service.info("Service.login remember skipped domain=\(service.domain) reason=unchanged")
            return .alreadySaved
        }
        if captured.values["password"] == nil, !siteEntries.isEmpty {
            Log.service.info("Service.login remember skipped domain=\(service.domain) reason=saved site=\(site)")
            return .alreadySaved
        }
        let key = existing?.key ?? "login.\(site).\(UUID().uuidString.prefix(8).lowercased())"
        let storageOwner = existing?.serviceID ?? owner
        let body = existing == nil
            ? String(localized: "Remember this login for \(site)?")
            : String(localized: "Update the saved password for \(captured.values["username"] ?? site) on \(site)?")
        let request = UserInputRequest(
            body: body,
            fields: [
                UserInputField(name: "username", label: String(localized: "Username"), kind: .text, prefill: captured.values["username"],
                               contentType: .username, storage: .secret(key: key, serviceID: storageOwner)),
                UserInputField(name: "password", label: String(localized: "Password"), kind: .secure, prefill: captured.values["password"],
                               contentType: .password, storage: .secret(key: key, serviceID: storageOwner)),
            ]
        )
        Log.service.info("Service.login remember offered domain=\(service.domain) site=\(site) username=\(captured.values["username"] != nil) password=\(captured.values["password"] != nil)")
        guard await rememberSecret(request) else {
            Log.service.info("Service.login remember declined domain=\(service.domain) site=\(site)")
            return .declined
        }
        do {
            try Secret.setAccess(key: key, consumer: owner, policy: .allow)
            Log.service.info("Service.login remember saved domain=\(service.domain) owner=\(storageOwner) site=\(site) updated=\(existing != nil)")
        } catch {
            Log.service.error("Service.login remember access", error: error)
        }
        return .saved
    }
}

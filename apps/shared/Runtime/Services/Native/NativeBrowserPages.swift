import Foundation
import WebKit

extension NativeServiceOperations {
    func openBrowserPage(url raw: String, networkContent: BrowserEventLog.NetworkContent) async throws -> JSONValue {
        let url = URL(string: raw)
        let userHost = url.flatMap(BrowserNavigation.userHost(of:)).flatMap { $0 == self.userHost ? $0 : nil }
        guard let url, BrowserNavigation.allowsServiceNavigation(url, userHost: userHost) else {
            throw RuntimeError.bridge("ox.web.browser.newPage requires an absolute public HTTPS URL. Simulator builds also allow loopback HTTP.")
        }
        let page = try await openAgentPage(url: url, networkContent: networkContent, userHost: userHost)
        let operationID = UUID()
        page.activeBrowserOperations.insert(operationID)
        defer {
            page.activeBrowserOperations.remove(operationID)
            page.lastActiveAt = Date()
        }
        page.frameTargets[page.mainFrameID].map(page.observe)
        Log.webView.info("Browser.open owner=\(id) page=\(page.logLabel) networkContent=\(networkContent.rawValue) userHost=\(userHost != nil)")
        return .object(["pageId": .string(page.id.uuidString), "mainFrameId": .string(page.mainFrameID)])
    }

    private func openAgentPage(url: URL, networkContent: BrowserEventLog.NetworkContent?, userHost: String?, reusing: UUID? = nil) async throws -> BrowserSession {
        guard let inspection = await serviceManager.browserService.inspectionAction() else { throw Service.EvalError.notReady }
        let service = serviceManager.browserService
        let action = Service.Action(service: service, definition: inspection.definition, baseURL: url,
                                    role: .blockingAction, scripts: inspection.scripts, scopeID: id)
        let page = try await service.openOwnedPage(for: action, owner: .browser(id), events: networkContent, userHost: userHost, reusing: reusing)
        do {
            _ = try await page.discoverFrames()
            _ = serviceManager.browserActionSessions.session(for: service, page: page, ownerID: id)
            return page
        } catch {
            serviceManager.browserSessions.close(page)
            throw error
        }
    }

    func livePage(_ pageID: String) async throws -> BrowserSession {
        let store = serviceManager.browserSessions
        if let dormant = store.dormantPage(pageID, scopeID: id) {
            let started = Date()
            store.forget(dormant.id)
            let page = try await openAgentPage(url: dormant.url, networkContent: dormant.networkContent, userHost: dormant.userHost, reusing: dormant.id)
            Log.webView.info("Browser.wake owner=\(id) page=\(page.logLabel) dormantSeconds=\(Int(-dormant.lastActiveAt.timeIntervalSinceNow)) ms=\(Int(-started.timeIntervalSinceNow * 1000))")
        }
        return try store.requirePage(pageID, scopeID: id)
    }

    func framePage(_ frameID: String) async throws -> BrowserSession {
        if let pageID = BrowserSession.pageID(ofMainFrame: frameID) { return try await livePage(pageID) }
        return try serviceManager.browserSessions.requireFramePage(frameID, scopeID: id)
    }

    func listBrowserPages() -> JSONValue {
        let timestamp = { (date: Date) in JSONValue.string(date.ISO8601Format(.init(includingFractionalSeconds: true))) }
        let pages = serviceManager.browserSessions.sessions.filter { $0.scopeID != nil && $0.isOpen }
        let live: [(Date, String, JSONValue)] = pages.map { page in
            let owned = page.scopeID == id
            let url = owned ? page.page.url?.absoluteString : page.page.url.flatMap(Self.origin)
            return (page.lastActiveAt, page.id.uuidString, .object([
                "pageId": .string(page.id.uuidString),
                "url": url.map(JSONValue.string) ?? .null,
                "title": .string(owned ? page.page.title : ""),
                "isLoading": .bool(page.page.isLoading),
                "busy": .bool(!page.isIdle),
                "owned": .bool(owned),
                "dormant": .bool(false),
                "lastActiveAt": timestamp(page.lastActiveAt),
            ]))
        }
        let dormant: [(Date, String, JSONValue)] = serviceManager.browserSessions.dormantPages.values.filter { $0.scopeID == id }.map { page in
            (page.lastActiveAt, page.id.uuidString, .object([
                "pageId": .string(page.id.uuidString),
                "url": .string(page.url.absoluteString),
                "title": .string(""),
                "isLoading": .bool(false),
                "busy": .bool(false),
                "owned": .bool(true),
                "dormant": .bool(true),
                "lastActiveAt": timestamp(page.lastActiveAt),
            ]))
        }
        let values = (live + dormant).sorted { ($0.0, $0.1) < ($1.0, $1.1) }.map(\.2)
        Log.webView.info("Browser.pages owner=\(id) owned=\(pages.count { $0.scopeID == id }) dormant=\(dormant.count) total=\(pages.count)")
        return .object(["pages": .array(values), "limit": .int(BrowserSessionStore.maximumAgentPages)])
    }

    func listBrowserFrames(pageID: String, attached: [Service] = []) async throws -> JSONValue {
        let page = try await livePage(pageID)
        let operationID = UUID()
        page.activeBrowserOperations.insert(operationID)
        defer {
            page.activeBrowserOperations.remove(operationID)
            page.lastActiveAt = Date()
        }
        guard page.secretAttempt?.holdsValues != true else {
            throw OxFunctionError(code: "page_locked", message: "The page holds a saved secret.", recovery: "Wait for the secret operation to finish.")
        }
        let frames = try await page.discoverFrames()
        frames.forEach(page.observe)
        return .object([
            "frames": page.frameMetadata(frames, services: serviceManager.services, attached: Set(attached.map(\.domain))),
            "framesTruncated": .bool(page.omittedFrames > 0),
        ])
    }

    private static func origin(_ url: URL) -> String? {
        guard let scheme = url.scheme, let host = url.host else { return nil }
        return "\(scheme)://\(host)\(url.port.map { ":\($0)" } ?? "")"
    }

    func browserSession(arguments: [String: JSONValue]) async throws -> ServiceBrowserActionSession {
        let page: BrowserSession
        if let frameID = arguments["frameId"]?.stringValue {
            page = try await framePage(frameID)
        } else if let pageID = arguments["pageId"]?.stringValue {
            page = try await livePage(pageID)
        } else {
            throw RuntimeError.bridge("An explicit pageId or frameId is required.")
        }
        try serviceManager.actionScheduler.requireNoPresentation(page)
        guard page.secretAttempt?.holdsValues != true else {
            throw OxFunctionError(code: "page_locked", message: "The page holds a saved secret.", recovery: "Wait for the secret operation to finish.")
        }
        return serviceManager.browserActionSessions.session(for: serviceManager.browserService, page: page, ownerID: id)
    }
}

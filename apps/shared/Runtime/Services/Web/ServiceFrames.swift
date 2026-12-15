import CryptoKit
import Foundation
import WebKit

extension BrowserSession {
    struct FrameTarget {
        let id: String
        let documentID: String
        let info: WebPage.FrameInfo?
        let origin: String
        let parentID: String?
        let isMainFrame: Bool

        func guarded(_ source: String) -> String {
            """
            if (window.__oxDocumentID !== \(JSONValue.string(documentID).jsonString()) || location.origin !== \(JSONValue.string(origin).jsonString())) throw Error('Frame document changed; inspect the page again');
            \(source)
            """
        }
    }

    static let mainFrameSuffix = ":main"

    var mainFrameID: String { id.uuidString + Self.mainFrameSuffix }

    static func pageID(ofMainFrame frameID: String) -> String? {
        frameID.hasSuffix(mainFrameSuffix) ? String(frameID.dropLast(mainFrameSuffix.count)) : nil
    }

    func observe(_ target: FrameTarget) {
        observedDocuments[target.id] = target.documentID
    }

    func requireObserved(_ target: FrameTarget) throws {
        guard observedDocuments[target.id] == target.documentID else {
            Log.webView.warning("BrowserSession.unobserved session=\(logLabel) frame=\(target.id) main=\(target.isMainFrame)")
            throw OxFunctionError(code: "page_changed", message: "The page changed since it was last inspected. No action was executed.",
                                  recovery: "Inspect the page again with frames or snapshot, then decide whether to invoke the action. Do not automatically repeat an action whose outcome is uncertain.")
        }
    }

    static let frameIdentityScript = """
    (() => {
      if (!Object.hasOwn(window, '__oxDocumentID')) Object.defineProperty(window, '__oxDocumentID', { value: crypto.randomUUID() });
    })();
    """

    static let windowOpenScript = """
    (() => {
      const open = window.open;
      Object.defineProperty(window, 'open', { configurable: true, writable: true, value: function (url) {
        let destination;
        try { destination = new URL(String(url ?? ''), location.href); } catch { return open.apply(this, arguments); }
        if (!url || !/^https?:$/.test(destination.protocol)) return open.apply(this, arguments);
        location.assign(destination.href);
        return window;
      } });
    })();
    """

    func observeFrames(_ action: WebPage.NavigationAction) {
        if let target = action.target, !target.isMainFrame { frameCandidates.append(target) }
        if !action.source.isMainFrame { frameCandidates.append(action.source) }
        if frameCandidates.count > 64 {
            omittedFrames += frameCandidates.count - 64
            frameCandidates.removeFirst(frameCandidates.count - 64)
        }
    }

    func discoverFrames() async throws -> [FrameTarget] {
        let generation = navigationGeneration
        let candidates: [WebPage.FrameInfo?] = [nil] + frameCandidates.map(Optional.some)
        var found: [String: FrameTarget] = [:]
        let clock = ContinuousClock()
        let deadline = clock.now.advanced(by: .seconds(3))
        for (index, candidate) in candidates.enumerated() {
            if clock.now >= deadline { omittedFrames += candidates.count - index; break }
            try Task.checkCancellation()
            guard isOpen, navigationGeneration == generation else { throw Service.EvalError.contextInvalidated }
            let source = """
            \(Self.frameIdentityScript)
            let parentID = null;
            try { if (window !== top) parentID = parent.__oxDocumentID || null; } catch {}
            return { id: window.__oxDocumentID, origin: location.origin, parentID };
            """
            guard let raw = try? await evalOnce(self, source, timeout: 1, frame: candidate),
                  let fields = JSONValue.from(raw).objectValue,
                  let documentID = fields["id"]?.stringValue,
                  let origin = fields["origin"]?.stringValue else { continue }
            guard origin != "null", let url = URL(string: origin), BrowserNavigation.allowsServiceNavigation(url, userHost: userHost) else {
                omittedFrames += 1
                continue
            }
            let id = candidate == nil ? mainFrameID : documentID
            found[id] = FrameTarget(id: id, documentID: documentID, info: candidate, origin: origin,
                                    parentID: fields["parentID"]?.stringValue, isMainFrame: candidate == nil)
        }
        guard isOpen, navigationGeneration == generation else { throw Service.EvalError.contextInvalidated }
        let mainDocument = found[mainFrameID]?.documentID
        found = found.mapValues { target in
            guard target.parentID != nil, target.parentID == mainDocument else { return target }
            return FrameTarget(id: target.id, documentID: target.documentID, info: target.info, origin: target.origin,
                               parentID: mainFrameID, isMainFrame: target.isMainFrame)
        }
        frameCandidates = found.values.compactMap(\.info)
        frameTargets = found
        return found.values.sorted { $0.id < $1.id }
    }

    func requireFrame(_ id: String) async throws -> FrameTarget {
        guard frameTargets[id] != nil || id == mainFrameID,
              let target = try await discoverFrames().first(where: { $0.id == id }) else {
            throw OxFunctionError(code: "frame_unavailable", message: "The selected frame document is no longer available. No action was executed.", recovery: "List the page's frames again. Do not automatically repeat an action whose outcome is uncertain.")
        }
        return target
    }

    func frameMetadata(_ targets: [FrameTarget], services: [Service], attached: Set<String>) -> JSONValue {
        .array(targets.map { target in
            let host = URL(string: target.origin)?.host ?? ""
            let service = services.filter { $0.isWebService && $0.isServiceHost(host) }.max { $0.domain.count < $1.domain.count }
            return .object([
                "id": .string(target.id),
                "parentId": target.parentID.map(JSONValue.string) ?? .null,
                "origin": .string(target.origin),
                "isMainFrame": .bool(target.isMainFrame),
                "serviceID": service.map { .string($0.definition.actionNamespace) } ?? .null,
                "attached": .bool(service.map { attached.contains($0.domain) } ?? false),
            ])
        })
    }
}

extension BrowserSession {
    func installFrameServices(_ services: [Service], on page: BrowserSession) async throws {
        guard owns(page), page.secretAttempt?.holdsValues != true else { throw EvalError.contextInvalidated }
        var sources = page.frameServiceSources
        for service in services where service.isWebService {
            try await manager.requireInvocationAccess(for: service)
            await service.loadManifest()
            if let source = service.resolutionState.resolved?.actions { sources[service.domain] = source }
        }
        let changed = page.frameServiceSources != sources
        if changed {
            page.frameServiceSources = sources
            page.reconfigureScripts()
        }
        let targets = try await page.discoverFrames()
        guard changed else { return }
        let script = frameServicesScript(page)
        for target in targets {
            _ = try await evalOnce(page, target.guarded(script), timeout: 3, frame: target.info)
        }
    }

    func frameServicesScript(_ page: BrowserSession) -> String {
        let sources = page.frameServiceSources
        let domains = sources.keys.sorted { $0.count > $1.count }
        let choices = JSONValue.array(domains.map(JSONValue.string)).jsonString()
        let installers = domains.map { domain in
            let version = SHA256.hash(data: Data(sources[domain]!.utf8)).map { String(format: "%02x", $0) }.joined()
            let identity = JSONValue.string(domain + ":" + version).jsonString()
            return """
            if (domain === \(JSONValue.string(domain).jsonString())) {
              if (window.__oxInstalledService === \(identity)) return;
              \(ServiceActionRuntime.source(domain: domain))
              \(sources[domain]!)
              window.__oxInstalledService = \(identity);
            }
            """
        }.joined(separator: "\n")
        return """
        (() => {
          const host = location.hostname.toLowerCase();
          const domain = \(choices).find(domain => host === domain || host.endsWith('.' + domain));
          if (!domain) return;
          \(installers)
        })();
        """
    }
}

import Foundation
import Observation
import WebKit

@MainActor
@Observable
final class ServiceBrowserSession {
    private final class Router {
        var openPopup: @MainActor (URLRequest) -> Bool = { _ in false }
        var openExternal: @MainActor (URL) -> Void = { _ in }
        var download: @MainActor () -> Bool = { false }
    }

    private struct NavigationDecider: WebPage.NavigationDeciding {
        let router: Router

        mutating func decidePolicy(
            for action: WebPage.NavigationAction,
            preferences: inout WebPage.NavigationPreferences
        ) async -> WKNavigationActionPolicy {
            guard action.target?.isMainFrame != false else { return .allow }
            guard !action.shouldPerformDownload else {
                return router.download() ? .download : .cancel
            }
            guard let url = action.request.url, let scheme = url.scheme?.lowercased() else { return .cancel }
            guard scheme == "about" || scheme == "http" || scheme == "https" else {
                router.openExternal(url)
                return .cancel
            }
            if action.target == nil {
                return router.openPopup(action.request) ? .allow : .cancel
            }
            return .allow
        }

        mutating func decidePolicy(for response: WebPage.NavigationResponse) async -> WKNavigationResponsePolicy {
            guard !BrowserDownloads.isDownload(response) else {
                return router.download() ? .download : .cancel
            }
            return .allow
        }
    }

    struct Notice: Equatable {
        let id = UUID()
        let message: String
        let isError: Bool
    }

    let serviceDomain: String
    let serviceTitle: String
    let initialURL: URL?
    let page: WebPage
    private(set) var errorMessage: String?
    private(set) var navigationNotice: Notice?

    private var navigationTask: Task<Void, Never>?
    private var started = false
    @ObservationIgnored private weak var serviceManager: ServiceManager?

    convenience init(service: Service, url: URL, serviceManager: ServiceManager) {
        self.init(domain: service.domain, title: service.title, url: url, serviceManager: serviceManager)
    }

    convenience init(url: URL, serviceManager: ServiceManager? = nil) {
        let host = url.host ?? url.absoluteString
        self.init(domain: host, title: host, url: url, serviceManager: serviceManager)
    }

    convenience init(serviceManager: ServiceManager) {
        self.init(domain: "", title: "", url: nil, serviceManager: serviceManager)
    }

    private init(domain: String, title: String, url: URL?, serviceManager: ServiceManager?) {
        let router = Router()
        self.serviceManager = serviceManager
        serviceDomain = domain
        serviceTitle = title
        initialURL = url
        if let serviceManager {
            page = WebPage(
                configuration: serviceManager.makePageConfiguration(),
                navigationDecider: NavigationDecider(router: router)
            )
        } else {
            page = WebPage(navigationDecider: NavigationDecider(router: router))
        }
        router.openPopup = { [weak self] request in self?.openPopup(request) ?? false }
        router.openExternal = { [weak self] url in self?.openExternal(url) }
        router.download = { [weak self] in self?.download() ?? false }
        #if targetEnvironment(simulator)
        page.isInspectable = true
        #endif
    }

    func dismissNavigationNotice() {
        navigationNotice = nil
    }

    private func download() -> Bool {
        let conversation = serviceManager?.downloadConversation(.selectedConversation)
        let preparation = BrowserDownloads.shared.prepare(page, conversation: conversation) { [weak self] report in
            self?.reportDownload(report)
        }
        Log.ui.info("ServiceBrowser.download domain=\(serviceDomain) preparation=\(preparation.rawValue)")
        switch preparation {
        case .ready:
            return true
        case .noConversation:
            navigationNotice = Notice(message: String(localized: "Open a conversation to save downloads. The current page has been kept."), isError: true)
        case .unsupported:
            navigationNotice = Notice(message: String(localized: "Downloads aren’t available in Ox’s browser. The current page has been kept."), isError: true)
        }
        return false
    }

    private func reportDownload(_ report: BrowserDownloads.Report) {
        switch report {
        case .started:
            return
        case .saved(_, let file, _):
            navigationNotice = Notice(message: String(localized: "Saved “\(file.displayName)” to the conversation."), isError: false)
        case .failed(_, let name, let reason):
            navigationNotice = Notice(message: String(localized: "Couldn’t download “\(name)”. \(reason)"), isError: true)
        case .cancelled(_, let name):
            navigationNotice = Notice(message: String(localized: "Cancelled downloading “\(name)”."), isError: false)
        }
    }

    private func openExternal(_ url: URL) {
        Task { @MainActor [weak self] in
            let opened = await ExternalURL.open(url)
            if !opened {
                self?.navigationNotice = Notice(message: String(localized: "No available app could open this link. The current page has been kept."), isError: true)
            }
            Log.ui.info("ServiceBrowser.external scheme=\(url.scheme ?? "none") opened=\(opened)")
        }
    }

    func start() {
        guard !started else { return }
        started = true
        errorMessage = nil
        guard let initialURL else {
            Log.ui.info("ServiceBrowser.load disposition=start-page")
            return
        }
        observeNavigations()
        page.load(initialURL)
        Log.ui.info("ServiceBrowser.load domain=\(serviceDomain) url=\(LogPrivacy.url(initialURL.absoluteString))")
    }

    func navigate(to url: URL) -> Bool {
        guard let scheme = url.scheme?.lowercased(), scheme == "http" || scheme == "https" else { return false }
        errorMessage = nil
        observeNavigations()
        page.load(url)
        return true
    }

    private func observeNavigations() {
        guard navigationTask == nil else { return }
        navigationTask = Task { @MainActor [weak self] in
            guard let self else { return }
            defer { navigationTask = nil }
            while !Task.isCancelled {
                do {
                    for try await event in page.navigations {
                        guard !Task.isCancelled else { return }
                        if event == .startedProvisionalNavigation {
                            errorMessage = nil
                        }
                        Log.ui.info("ServiceBrowser.navigation domain=\(serviceDomain) event=\(String(describing: event)) host=\(page.url?.host?.lowercased() ?? "?")")
                    }
                    return
                } catch is CancellationError {
                    return
                } catch {
                    guard !Task.isCancelled else { return }
                    if WebPage.NavigationError.isCancellation(error) {
                        Log.ui.info("ServiceBrowser.navigation cancelled domain=\(serviceDomain)")
                        continue
                    }
                    errorMessage = error.localizedDescription
                    Log.ui.error("ServiceBrowser.navigation failed domain=\(serviceDomain) error=\(LogPrivacy.text(error.localizedDescription))")
                    return
                }
            }
        }
    }

    func stop() {
        navigationTask?.cancel()
        navigationTask = nil
        page.stopLoading()
    }

    func goBack() {
        guard let item = page.backForwardList.backList.last else { return }
        observeNavigations()
        page.load(item)
    }

    func goForward() {
        guard let item = page.backForwardList.forwardList.first else { return }
        observeNavigations()
        page.load(item)
    }

    func reloadOrStop() {
        errorMessage = nil
        if page.isLoading {
            page.stopLoading()
        } else {
            observeNavigations()
            page.reload()
        }
    }

    private func openPopup(_ request: URLRequest) -> Bool {
        if WebPagePopups.shared.install(on: page) == .installed {
            Log.ui.info("ServiceBrowser.popup domain=\(serviceDomain) host=\(request.url?.host?.lowercased() ?? "?") disposition=window")
            return true
        }
        errorMessage = nil
        observeNavigations()
        page.load(request)
        Log.ui.info("ServiceBrowser.popup domain=\(serviceDomain) host=\(request.url?.host?.lowercased() ?? "?") disposition=same-page")
        return false
    }
}

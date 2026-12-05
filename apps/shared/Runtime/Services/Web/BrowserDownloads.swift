import Foundation
import ObjectiveC
import WebKit

@MainActor
final class BrowserDownloads: NSObject, WKDownloadDelegate {
    enum Destination {
        case conversation(UUID)
        case selectedConversation
    }

    enum Preparation: String {
        case ready
        case noConversation
        case unsupported
    }

    enum Report {
        case started(id: UUID, suggestedFilename: String, url: URL?)
        case saved(id: UUID, file: FileItem, bytes: Int)
        case failed(id: UUID, suggestedFilename: String, reason: String)
        case cancelled(id: UUID, suggestedFilename: String)
    }

    @MainActor
    @Observable
    final class Activity {
        struct Item: Identifiable {
            let id: UUID
            let name: String
            let progress: Progress
            let download: WKDownload
        }

        private(set) var items: [ObjectIdentifier: [Item]] = [:]

        func items(for page: WebPage) -> [Item] {
            items[ObjectIdentifier(page)] ?? []
        }

        fileprivate func add(_ item: Item, page: ObjectIdentifier) {
            items[page, default: []].append(item)
        }

        fileprivate func remove(_ id: UUID, page: ObjectIdentifier) {
            items[page]?.removeAll { $0.id == id }
            if items[page]?.isEmpty == true { items[page] = nil }
        }
    }

    private final class Owner {
        let page: ObjectIdentifier
        weak var conversation: Conversation?
        let report: @MainActor (Report) -> Void

        init(page: ObjectIdentifier, conversation: Conversation, report: @escaping @MainActor (Report) -> Void) {
            self.page = page
            self.conversation = conversation
            self.report = report
        }
    }

    private struct Staged {
        let id: UUID
        let directory: URL
        let file: URL
        let suggestedFilename: String
        let url: URL?
        let startedAt: Date
    }

    private enum State {
        case pending(Owner, url: URL?)
        case writing(Owner, Staged)
    }

    static let shared = BrowserDownloads()
    let activity = Activity()

    private static var stagingRoot: URL {
        FileManager.default.temporaryDirectory.appending(path: "BrowserDownloads", directoryHint: .isDirectory)
    }

    override private init() {
        super.init()
        if (try? FileManager.default.removeItem(at: Self.stagingRoot)) != nil {
            Log.webView.info("BrowserDownloads.staging cleared leftovers")
        }
    }

    private static let becameDownloadSelectors = [
        "webView:navigationAction:didBecomeDownload:",
        "webView:navigationResponse:didBecomeDownload:",
    ].map(NSSelectorFromString)

    private let owners = NSMapTable<WKWebView, Owner>.weakToStrongObjects()
    private var downloads: [ObjectIdentifier: State] = [:]
    private var extendedClasses: Set<ObjectIdentifier> = []

    static func isDownload(_ response: WebPage.NavigationResponse) -> Bool {
        let disposition = (response.response as? HTTPURLResponse)?.value(forHTTPHeaderField: "Content-Disposition")
        return !response.canShowMimeType
            || disposition?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased().hasPrefix("attachment") == true
    }

    static func isPageData(_ url: URL?) -> Bool {
        ["blob", "data"].contains(url?.scheme?.lowercased())
    }

    func prepare(_ page: WebPage, conversation: Conversation?, report: @escaping @MainActor (Report) -> Void) -> Preparation {
        guard let conversation else { return .noConversation }
        guard let webView = WebPagePopups.backingWebView(page), install(on: webView) else { return .unsupported }
        owners.setObject(Owner(page: ObjectIdentifier(page), conversation: conversation, report: report), forKey: webView)
        return .ready
    }

    private func install(on webView: WKWebView) -> Bool {
        guard let delegate = webView.navigationDelegate, let delegateClass = object_getClass(delegate) else {
            Log.webView.error("BrowserDownloads.install status=unsupported reason=no-navigation-delegate")
            return false
        }
        let key = ObjectIdentifier(delegateClass)
        guard !extendedClasses.contains(key) else { return true }
        if Self.becameDownloadSelectors.contains(where: { class_respondsToSelector(delegateClass, $0) }) {
            Log.webView.error("BrowserDownloads.install status=unsupported reason=existing-handler class=\(NSStringFromClass(delegateClass))")
            return false
        }
        let handler: @convention(block) (AnyObject, WKWebView, AnyObject, WKDownload) -> Void = { _, webView, _, download in
            MainActor.assumeIsolated { BrowserDownloads.shared.adopt(download, from: webView) }
        }
        for selector in Self.becameDownloadSelectors {
            guard class_addMethod(delegateClass, selector, imp_implementationWithBlock(handler), "v@:@@@") else {
                Log.webView.error("BrowserDownloads.install status=unsupported reason=add-method-failed")
                return false
            }
        }
        extendedClasses.insert(key)
        webView.navigationDelegate = delegate
        Log.webView.info("BrowserDownloads.install extended class=\(NSStringFromClass(delegateClass))")
        return true
    }

    private func adopt(_ download: WKDownload, from webView: WKWebView) {
        guard let owner = owners.object(forKey: webView) else {
            Log.webView.error("BrowserDownloads.adopt status=unowned host=\(download.originalRequest?.url?.host?.lowercased() ?? "?")")
            download.cancel { _ in }
            return
        }
        downloads[ObjectIdentifier(download)] = .pending(owner, url: download.originalRequest?.url)
        download.delegate = self
    }

    func download(_ download: WKDownload, decideDestinationUsing response: URLResponse, suggestedFilename: String) async -> URL? {
        let key = ObjectIdentifier(download)
        guard case .pending(let owner, let url) = downloads[key] else { return nil }
        let id = UUID()
        let name = FileStore.sanitizedFilename(suggestedFilename)
        let directory = Self.stagingRoot.appending(path: id.uuidString, directoryHint: .isDirectory)
        do {
            try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        } catch {
            downloads[key] = nil
            Log.webView.error("BrowserDownloads.stage failed error=\(error.localizedDescription)")
            owner.report(.failed(id: id, suggestedFilename: name, reason: error.localizedDescription))
            return nil
        }
        let staged = Staged(id: id, directory: directory, file: directory.appending(path: name), suggestedFilename: name, url: url, startedAt: Date())
        downloads[key] = .writing(owner, staged)
        activity.add(Activity.Item(id: id, name: name, progress: download.progress, download: download), page: owner.page)
        Log.webView.info("BrowserDownloads.started id=\(id.uuidString.prefix(8)) host=\(url?.host?.lowercased() ?? url?.scheme ?? "?") mime=\(response.mimeType ?? "?") expectedBytes=\(response.expectedContentLength)")
        owner.report(.started(id: id, suggestedFilename: name, url: url))
        return staged.file
    }

    func downloadDidFinish(_ download: WKDownload) {
        guard case .writing(let owner, let staged) = downloads.removeValue(forKey: ObjectIdentifier(download)) else { return }
        Task { await publish(staged, to: owner) }
    }

    func download(_ download: WKDownload, didFailWithError error: any Error, resumeData: Data?) {
        switch downloads.removeValue(forKey: ObjectIdentifier(download)) {
        case .writing(let owner, let staged):
            try? FileManager.default.removeItem(at: staged.directory)
            activity.remove(staged.id, page: owner.page)
            if (error as NSError).domain == NSURLErrorDomain, (error as NSError).code == NSURLErrorCancelled {
                Log.webView.info("BrowserDownloads.cancelled id=\(staged.id.uuidString.prefix(8))")
                owner.report(.cancelled(id: staged.id, suggestedFilename: staged.suggestedFilename))
                return
            }
            Log.webView.error("BrowserDownloads.failed id=\(staged.id.uuidString.prefix(8)) error=\(error.localizedDescription)")
            owner.report(.failed(id: staged.id, suggestedFilename: staged.suggestedFilename, reason: error.localizedDescription))
        case .pending(let owner, let url):
            Log.webView.error("BrowserDownloads.failed stage=pending error=\(error.localizedDescription)")
            owner.report(.failed(id: UUID(), suggestedFilename: url?.lastPathComponent ?? "", reason: error.localizedDescription))
        case nil:
            return
        }
    }

    func cancel(_ item: Activity.Item) {
        Log.webView.info("BrowserDownloads.cancel id=\(item.id.uuidString.prefix(8))")
        let key = ObjectIdentifier(item.download)
        item.download.cancel { _ in
            Task { @MainActor in BrowserDownloads.shared.finishCancellation(key) }
        }
    }

    private func finishCancellation(_ key: ObjectIdentifier) {
        guard case .writing(let owner, let staged) = downloads.removeValue(forKey: key) else { return }
        try? FileManager.default.removeItem(at: staged.directory)
        activity.remove(staged.id, page: owner.page)
        Log.webView.info("BrowserDownloads.cancelled id=\(staged.id.uuidString.prefix(8))")
        owner.report(.cancelled(id: staged.id, suggestedFilename: staged.suggestedFilename))
    }

    private func publish(_ staged: Staged, to owner: Owner) async {
        defer {
            try? FileManager.default.removeItem(at: staged.directory)
            activity.remove(staged.id, page: owner.page)
        }
        let bytes = (try? staged.file.resourceValues(forKeys: [.fileSizeKey]).fileSize) ?? 0
        let ms = Int(Date().timeIntervalSince(staged.startedAt) * 1000)
        guard let conversation = owner.conversation else {
            Log.webView.error("BrowserDownloads.publish id=\(staged.id.uuidString.prefix(8)) status=conversation-closed bytes=\(bytes)")
            owner.report(.failed(id: staged.id, suggestedFilename: staged.suggestedFilename, reason: L10n.string("The conversation is no longer open.")))
            return
        }
        do {
            let file = try await conversation.saveBrowserDownload(contentsOf: staged.file, fileName: staged.suggestedFilename)
            Log.webView.info("BrowserDownloads.saved id=\(staged.id.uuidString.prefix(8)) conversation=\(conversation.id) bytes=\(bytes) ms=\(ms)")
            owner.report(.saved(id: staged.id, file: file, bytes: bytes))
        } catch {
            Log.webView.error("BrowserDownloads.publish id=\(staged.id.uuidString.prefix(8)) conversation=\(conversation.id) bytes=\(bytes) error=\(error.localizedDescription)")
            owner.report(.failed(id: staged.id, suggestedFilename: staged.suggestedFilename, reason: error.localizedDescription))
        }
    }
}

extension Conversation {
    func saveBrowserDownload(contentsOf url: URL, fileName: String) async throws -> FileItem {
        let file = try await importAttachment(contentsOf: url, fileName: fileName, transfer: .move)
        filesChanged()
        if currentExecutionID == nil, isBusy {
            Log.session.info("Conversation.download deferred until idle file=\(file.fileName)")
            while isBusy, currentExecutionID == nil {
                try? await Task.sleep(for: .milliseconds(250))
            }
        }
        embedFile(file)
        return file
    }
}

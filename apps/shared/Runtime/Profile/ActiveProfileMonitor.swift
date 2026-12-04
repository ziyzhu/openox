import Foundation

nonisolated enum ProfileContentArea: String, CaseIterable, Sendable {
    case configuration
    case memory
    case skills
    case conversations = "chats"
    case files

    static let all = Set(allCases)
}

nonisolated enum ProfileChange: Equatable, Sendable {
    case ownState
    case area(ProfileContentArea, path: String)
    case unresolved

    init(_ url: URL?, under root: URL) {
        let rootComponents = root.resolvingSymlinksInPath().pathComponents
        guard let itemComponents = url?.resolvingSymlinksInPath().pathComponents,
              itemComponents.starts(with: rootComponents), itemComponents.count > rootComponents.count else {
            self = .unresolved
            return
        }
        let relative = Array(itemComponents.dropFirst(rootComponents.count))
        let path = relative.joined(separator: "/")
        switch relative[0] {
        case ".ox": self = .ownState
        case let name where relative.count == 1 && name.hasPrefix("state.sqlite"): self = .ownState
        case "MEMORY.md": self = .area(.memory, path: path)
        case "skills": self = .area(.skills, path: path)
        case "chats": self = .area(.conversations, path: path)
        case "profile.json": self = .area(.configuration, path: path)
        default: self = .area(.files, path: path)
        }
    }
}

nonisolated struct ProfileFingerprint: Equatable, Sendable {
    private struct Stamp: Equatable {
        let modified: Date?
        let size: Int?

        init(_ url: URL) {
            let values = try? url.resourceValues(forKeys: [.contentModificationDateKey, .fileSizeKey])
            modified = values?.contentModificationDate
            size = values?.fileSize
        }
    }

    private let memory: Stamp
    private let configuration: Stamp
    private let skills: [String: Stamp]
    private let entries: Set<String>

    init(root: URL) {
        let manager = FileManager.default
        memory = Stamp(root.appendingPathComponent("MEMORY.md"))
        configuration = Stamp(root.appendingPathComponent("profile.json"))
        let directory = root.appendingPathComponent("skills", isDirectory: true)
        let prefix = directory.path + "/"
        var skills: [String: Stamp] = [:]
        for case let url as URL in manager.enumerator(at: directory, includingPropertiesForKeys: [.contentModificationDateKey, .fileSizeKey]) ?? .init() {
            skills[String(url.path.dropFirst(prefix.count))] = Stamp(url)
        }
        self.skills = skills
        entries = Set((try? manager.contentsOfDirectory(atPath: root.path)) ?? []).filter { ProfileChange(root.appendingPathComponent($0), under: root) != .ownState }
    }

    func areas(changedIn current: ProfileFingerprint) -> Set<ProfileContentArea> {
        var areas: Set<ProfileContentArea> = []
        if memory != current.memory { areas.insert(.memory) }
        if configuration != current.configuration { areas.insert(.configuration) }
        if skills != current.skills { areas.insert(.skills) }
        if entries != current.entries { areas.insert(.files) }
        return areas
    }
}

private final class ProfileDirectoryPresenter: NSObject, NSFilePresenter, @unchecked Sendable {
    let presentedItemURL: URL?
    let presentedItemOperationQueue: OperationQueue
    private let changed: @Sendable (URL?) -> Void

    init(url: URL, changed: @escaping @Sendable (URL?) -> Void) {
        presentedItemURL = url
        presentedItemOperationQueue = OperationQueue()
        presentedItemOperationQueue.maxConcurrentOperationCount = 1
        presentedItemOperationQueue.qualityOfService = .utility
        self.changed = changed
    }

    func presentedItemDidChange() {
        changed(presentedItemURL)
    }

    func presentedSubitemDidAppear(at url: URL) {
        changed(url)
    }

    func presentedSubitemDidChange(at url: URL) {
        changed(url)
    }

    func presentedSubitem(at oldURL: URL, didMoveTo newURL: URL) {
        changed(oldURL)
        changed(newURL)
    }

    func accommodatePresentedSubitemDeletion(at url: URL, completionHandler: @escaping ((any Error)?) -> Void) {
        changed(url)
        completionHandler(nil)
    }
}

@MainActor
final class ActiveProfileMonitor {
    private struct Pending {
        var areas: Set<ProfileContentArea> = []
        var paths: [String] = []
        var events = 0
        var unresolved = 0

        var isEmpty: Bool { events == 0 }
    }

    private enum Delivery {
        case idle
        case debouncing(Task<Void, Never>)
        case delivering
    }

    private struct Watch {
        let root: URL
        let presenter: ProfileDirectoryPresenter
        var changed: (Set<ProfileContentArea>) async -> Void
    }

    private var watch: Watch?
    private var fileMetadataQuery: NSMetadataQuery?
    private var fileMetadataObservers: [NSObjectProtocol] = []
    private var pending = Pending()
    private var delivery = Delivery.idle
    private var fingerprint: ProfileFingerprint?
    private var ownStateEvents = 0

    func activate(scope: ProfileScope, changed: @escaping (Set<ProfileContentArea>) async -> Void) {
        let root = scope.root
        if watch?.root == root {
            watch?.changed = changed
            return
        }
        deactivate()
        let presenter = ProfileDirectoryPresenter(url: root) { [weak self] url in
            let change = ProfileChange(url, under: root)
            Task { @MainActor [weak self] in self?.record(change, in: root) }
        }
        let watch = Watch(root: root, presenter: presenter, changed: changed)
        self.watch = watch
        NSFileCoordinator.addFilePresenter(presenter)
        if scope.location == .iCloud { startFileMetadataQuery(in: scope) }
        Task { [weak self] in
            let baseline = await Self.fingerprint(of: root)
            guard let self, self.watch?.root == root, self.fingerprint == nil else { return }
            self.fingerprint = baseline
        }
        Log.app.info("ActiveProfileMonitor.activate root=\(root.lastPathComponent) generation=\(scope.generation)")
    }

    func deactivate() {
        if case .debouncing(let task) = delivery { task.cancel() }
        delivery = .idle
        pending = Pending()
        fingerprint = nil
        ownStateEvents = 0
        fileMetadataQuery?.stop()
        fileMetadataQuery = nil
        fileMetadataObservers.forEach(NotificationCenter.default.removeObserver)
        fileMetadataObservers = []
        guard let watch else { return }
        NSFileCoordinator.removeFilePresenter(watch.presenter)
        self.watch = nil
        Log.app.info("ActiveProfileMonitor.deactivate")
    }

    private func record(_ change: ProfileChange, in root: URL) {
        guard watch?.root == root else { return }
        switch change {
        case .ownState:
            ownStateEvents += 1
            return
        case .area(let area, let path):
            pending.areas.insert(area)
            if pending.paths.count < 3, !pending.paths.contains(path) { pending.paths.append(String(path.prefix(80))) }
        case .unresolved:
            pending.unresolved += 1
        }
        pending.events += 1
        switch delivery {
        case .idle:
            debounce()
        case .debouncing(let task):
            task.cancel()
            debounce()
        case .delivering:
            break
        }
    }

    private func debounce() {
        delivery = .debouncing(Task { @MainActor [weak self] in
            try? await Task.sleep(nanoseconds: 300_000_000)
            guard !Task.isCancelled else { return }
            await self?.deliver()
        })
    }

    private func deliver() async {
        guard let watch else { return }
        delivery = .delivering
        let batch = pending
        pending = Pending()
        let ownState = ownStateEvents
        ownStateEvents = 0
        let startedAt = Date()
        var areas = batch.areas
        if batch.unresolved > 0 {
            let current = await Self.fingerprint(of: watch.root)
            guard self.watch?.presenter === watch.presenter else { return }
            if let fingerprint { areas.formUnion(fingerprint.areas(changedIn: current)) }
            fingerprint = current
        }
        let names = areas.isEmpty ? "none" : areas.map(\.rawValue).sorted().joined(separator: ",")
        Log.app.info("ActiveProfileMonitor.changed areas=\(names) events=\(batch.events) unresolved=\(batch.unresolved) ownState=\(ownState) paths=\(batch.paths.joined(separator: ","))")
        if !areas.isEmpty { await self.watch?.changed(areas) }
        guard self.watch?.presenter === watch.presenter else { return }
        let durationMs = Int(Date().timeIntervalSince(startedAt) * 1_000)
        if pending.isEmpty {
            delivery = .idle
        } else {
            Log.app.info("ActiveProfileMonitor.coalesced events=\(pending.events) deliveryMs=\(durationMs)")
            debounce()
        }
    }

    private static func fingerprint(of root: URL) async -> ProfileFingerprint {
        await Task.detached(priority: .utility) { ProfileFingerprint(root: root) }.value
    }

    private func startFileMetadataQuery(in scope: ProfileScope) {
        let root = scope.root
        let directory = root.appendingPathComponent("artifacts", isDirectory: true)
        let query = NSMetadataQuery()
        query.searchScopes = [NSMetadataQueryUbiquitousDocumentsScope]
        query.predicate = NSPredicate(
            format: "%K BEGINSWITH %@",
            NSMetadataItemPathKey,
            directory.path + "/"
        )
        for name in [Notification.Name.NSMetadataQueryDidFinishGathering, .NSMetadataQueryDidUpdate] {
            fileMetadataObservers.append(NotificationCenter.default.addObserver(
                forName: name,
                object: query,
                queue: .main
            ) { [weak self] _ in
                Task { @MainActor [weak self] in self?.record(.area(.files, path: "artifacts"), in: root) }
            })
        }
        fileMetadataQuery = query
        query.start()
    }
}

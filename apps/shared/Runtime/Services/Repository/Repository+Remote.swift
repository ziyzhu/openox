import Foundation
import SwiftGitX
import libgit2

extension Repository {
    func setEnabled(repositoryID: String, enabled: Bool) throws {
        if isMounted(repositoryID) {
            try mountedRepositories.setEnabled(repositoryID, enabled: enabled)
            return
        }
        let previous = configuration
        if repositoryID == Self.bundledID {
            configuration.bundledEnabled = enabled
        } else if repositoryID == Self.localID {
            configuration.localEnabled = enabled
        } else if repositoryID == Self.developmentID, developmentRemote != nil {
            configuration.developmentEnabled = enabled
        } else if let index = configuration.repositories.firstIndex(where: { $0.id == repositoryID }) {
            configuration.repositories[index].isEnabled = enabled
        } else {
            throw Failure(message: "Repository not found")
        }
        do {
            try saveConfiguration()
        } catch {
            configuration = previous
            throw error
        }
        Log.service.info("Repository.enabled id=\(repositoryID) enabled=\(enabled)")
    }

    func setServiceEnabled(repositoryID: String, serviceID: String, enabled: Bool) throws {
        let previous = configuration
        var disabled = Set(configuration.disabledServices[repositoryID] ?? [])
        if enabled { disabled.remove(serviceID) } else { disabled.insert(serviceID) }
        configuration.disabledServices[repositoryID] = disabled.isEmpty ? nil : disabled.sorted()
        do {
            try saveConfiguration()
        } catch {
            configuration = previous
            throw error
        }
        Log.service.info("Repository.serviceEnabled repository=\(repositoryID) service=\(serviceID) enabled=\(enabled)")
    }

    func setResolution(serviceID: String, repositoryID: String) async throws -> Bool {
        let catalog = try await monoRepository()
        guard let conflict = catalog.conflicts.first(where: { $0.serviceID == serviceID }),
              conflict.candidates.contains(where: { $0.repositoryID == repositoryID }) else {
            throw Failure(message: "Choose an available service source from ox.repository.conflicts.")
        }
        guard conflict.selectedRepositoryID != repositoryID else { return false }
        let previous = configuration.resolutions[serviceID]
        configuration.resolutions[serviceID] = repositoryID
        do {
            try saveConfiguration()
        } catch {
            configuration.resolutions[serviceID] = previous
            throw error
        }
        Log.service.info("Repository.resolution service=\(serviceID) repository=\(repositoryID)")
        return true
    }

    func install(from origin: URL, commit: String? = nil, token: String? = nil) async throws {
        try Self.validateOrigin(origin)
        if let commit, !Self.isCommitHash(commit) {
            throw Failure(message: "Use the full 40-character commit hash")
        }
        if let existing = configuration.repositories.first(where: { $0.origin == origin }) {
            try await reinstall(existing, commit: commit, token: token)
            return
        }
        let id = UUID().uuidString.lowercased()
        try FileManager.default.createDirectory(at: repositoriesRoot, withIntermediateDirectories: true)
        try FileManager.default.createDirectory(at: repositoryStaging, withIntermediateDirectories: true)
        let staging = repositoryStaging.appendingPathComponent("installing-\(id)", isDirectory: true)
        let destinationRoot = repositoriesRoot
        var savedToken = false
        do {
            Log.service.info("Repository.install origin=\(Self.redacted(origin)) id=\(id) commit=\(commit ?? "head") auth=\(token == nil ? "none" : "token")")
            let package = try await downloadSnapshot(from: origin, commit: commit, to: staging, provenance: .remote, token: token)
            guard repositoriesRoot == destinationRoot else { throw CancellationError() }
            if let token {
                try Secret.saveRepositoryToken(token, repositoryID: id, origin: origin)
                savedToken = true
            }
            let directoryName = try Self.availableDirectoryName(for: package.name, at: repositoriesRoot, excluding: configuration.repositories.compactMap(\.directoryName))
            let destination = repositoriesRoot.appendingPathComponent(directoryName, isDirectory: true)
            try publishSnapshot(at: destination, staging: staging, repositoryID: id, provenance: .remote, replacingExisting: false)
            configuration.repositories.append(InstalledRepository(id: id, origin: origin, isEnabled: true, directoryName: directoryName, commit: commit))
            try saveConfiguration()
        } catch {
            try? FileManager.default.removeItem(at: staging)
            if savedToken { try? Secret.removeRepositoryToken(repositoryID: id) }
            throw Failure(message: Self.errorMessage(error))
        }
    }

    private func reinstall(_ stored: InstalledRepository, commit: String?, token: String?) async throws {
        try FileManager.default.createDirectory(at: repositoryStaging, withIntermediateDirectories: true)
        let staging = repositoryStaging.appendingPathComponent("updating-\(stored.id)", isDirectory: true)
        let provided = token
        let token = provided ?? Secret.repositoryToken(repositoryID: stored.id, origin: stored.origin)
        do {
            Log.service.info("Repository.reinstall origin=\(Self.redacted(stored.origin)) id=\(stored.id) from=\(stored.commit ?? "head") to=\(commit ?? "head") auth=\(token == nil ? "none" : "token")")
            try await replaceSnapshot(from: stored.origin, commit: commit, at: repositoryDirectory(stored.id), staging: staging, repositoryID: stored.id, provenance: .remote, token: token)
            if let provided { try Secret.saveRepositoryToken(provided, repositoryID: stored.id, origin: stored.origin) }
            guard let index = configuration.repositories.firstIndex(where: { $0.id == stored.id }) else {
                throw Failure(message: "Repository not found")
            }
            configuration.repositories[index].commit = commit
            do {
                try saveConfiguration()
            } catch {
                configuration.repositories[index].commit = stored.commit
                throw error
            }
        } catch {
            try? FileManager.default.removeItem(at: staging)
            throw Failure(message: Self.errorMessage(error))
        }
    }

    func update(repositoryID: String) async throws {
        if isMounted(repositoryID) { return }
        if repositoryID == Self.developmentID, let developmentRemote {
            Log.service.info("Repository.update origin=\(Self.redacted(developmentRemote)) id=\(Self.developmentID)")
            try await syncDevelopmentRepository()
            return
        }
        guard let stored = configuration.repositories.first(where: { $0.id == repositoryID }) else {
            throw Failure(message: "Repository not found")
        }
        let destination = repositoryDirectory(repositoryID)
        try FileManager.default.createDirectory(at: repositoryStaging, withIntermediateDirectories: true)
        let staging = repositoryStaging.appendingPathComponent("updating-\(repositoryID)", isDirectory: true)
        let token = Secret.repositoryToken(repositoryID: repositoryID, origin: stored.origin)
        do {
            Log.service.info("Repository.update origin=\(Self.redacted(stored.origin)) id=\(repositoryID) commit=\(stored.commit ?? "head") auth=\(token == nil ? "none" : "token")")
            try await replaceSnapshot(from: stored.origin, commit: stored.commit, at: destination, staging: staging, repositoryID: repositoryID, provenance: .remote, token: token)
        } catch {
            try? FileManager.default.removeItem(at: staging)
            throw Failure(message: Self.errorMessage(error))
        }
    }

    func remove(repositoryID: String) throws {
        if isMounted(repositoryID) {
            try mountedRepositories.disconnect(repositoryID)
            return
        }
        guard repositoryID != Self.bundledID,
              repositoryID != Self.localID,
              let index = configuration.repositories.firstIndex(where: { $0.id == repositoryID })
        else { throw Failure(message: "Repository not found") }
        configuration.repositories.remove(at: index)
        configuration.resolutions = configuration.resolutions.filter { $0.value != repositoryID }
        configuration.disabledServices[repositoryID] = nil
        try saveConfiguration()
        do {
            try Secret.removeRepositoryToken(repositoryID: repositoryID)
        } catch {
            Log.service.warning("Repository.remove token cleanup failed id=\(repositoryID) error=\(error.localizedDescription)")
        }
        Log.service.info("Repository.remove id=\(repositoryID)")
    }

    func connectMountedRepository(path: String) async throws -> String {
        let components = path.split(separator: "/", omittingEmptySubsequences: false).map(String.init)
        guard components.count >= 2, ["mounts", "files"].contains(components[0]), components.allSatisfy({ !$0.isEmpty }),
              path.utf8.count <= 2048 else { throw Failure(message: "Use mounts/<grant-id>[/repository-subfolder]") }
        let grantID = components[1]
        let relativePath = Array(components.dropFirst(2))
        let root = try await DeviceFolderStore.shared.repositoryRoot(grantID: grantID, relativePath: relativePath, profileId: StorageRoot.shared.activeId)
        _ = try Self.loadPackage(at: root, provenance: .mounted)
        let record = try mountedRepositories.connect(grantID: grantID, relativePath: relativePath)
        Log.service.info("Repository.mounted connected id=\(record.id) grant=\(grantID)")
        return record.id
    }

    func requireMountedAccess(_ id: String) async throws {
        guard let record = try mountedRecord(id), record.isEnabled else {
            throw Failure(message: "Mounted repository is disconnected or disabled")
        }
        _ = try await DeviceFolderStore.shared.repositoryRoot(grantID: record.grantID, relativePath: record.relativePath, profileId: StorageRoot.shared.activeId)
    }

    func mountedRecord(_ id: String) throws -> MountedRepositoryStore.Record? {
        try mountedRepositories.records().first { $0.id == id }
    }

    private func isMounted(_ id: String) -> Bool {
        (try? mountedRecord(id)) != nil
    }

    func disconnectMountedRepository(_ id: String) throws {
        try mountedRepositories.disconnect(id)
        activeSources = activeSources.filter { $0.value.repositoryID != id }
        Log.service.info("Repository.mounted disconnected id=\(id)")
    }

    private func syncDevelopmentRepository() async throws {
        guard let developmentRemote else { return }
        let root = AppStoragePaths.developmentRepositorySnapshot
        let staging = root.deletingLastPathComponent().appendingPathComponent(".updating-development", isDirectory: true)
        do {
            try await replaceSnapshot(from: developmentRemote, commit: nil, at: root, staging: staging, repositoryID: Self.developmentID, provenance: .development)
        } catch {
            throw Failure(message: Self.errorMessage(error))
        }
    }

    private func downloadSnapshot(from origin: URL, commit: String?, to staging: URL, provenance: Descriptor.Provenance, token: String? = nil) async throws -> Package {
        try? FileManager.default.removeItem(at: staging)
        let repository: SwiftGitX.Repository
        if let token {
            try RepositoryCloneCredential(origin: origin, token: token).clone(to: staging)
            repository = try SwiftGitX.Repository.open(at: staging)
        } else {
            repository = try await SwiftGitX.Repository.clone(from: origin, to: staging)
        }
        if let commit {
            guard let pinned: Commit = try? repository.show(id: OID(hex: commit)) else {
                throw Failure(message: "Commit \(commit.prefix(8)) was not found in this repository")
            }
            try repository.reset(to: pinned, mode: .hard)
        }
        guard let head = try repository.HEAD.target as? Commit else { throw Failure(message: "Repository HEAD is not a commit") }
        let package = try Self.loadPackage(at: staging, provenance: provenance)
        try FileManager.default.removeItem(at: staging.appendingPathComponent(".git", isDirectory: true))
        Log.service.info("Repository.snapshot downloaded provenance=\(provenance.rawValue) head=\(head.id.abbreviated)")
        return package
    }

    private func replaceSnapshot(from origin: URL, commit: String?, at destination: URL, staging: URL, repositoryID: String, provenance: Descriptor.Provenance, token: String? = nil) async throws {
        let destinationRoot = repositoriesRoot
        do {
            _ = try await downloadSnapshot(from: origin, commit: commit, to: staging, provenance: provenance, token: token)
            guard repositoriesRoot == destinationRoot else { throw CancellationError() }
            try publishSnapshot(at: destination, staging: staging, repositoryID: repositoryID, provenance: provenance)
        } catch {
            try? FileManager.default.removeItem(at: staging)
            throw error
        }
    }

    private func publishSnapshot(at destination: URL, staging: URL, repositoryID: String, provenance: Descriptor.Provenance, replacingExisting: Bool = true) throws {
        let manager = FileManager.default
        let backup = staging.deletingLastPathComponent().appendingPathComponent("repository-backup-\(repositoryID)", isDirectory: true)
        guard !manager.fileExists(atPath: backup.path) else {
            throw Failure(message: "A repository update needs recovery. Reopen Ox to recover its files before syncing again.")
        }
        var movedExisting = false
        if manager.fileExists(atPath: destination.path) {
            guard replacingExisting else { throw Failure(message: "A folder already exists at Repositories/\(destination.lastPathComponent). Try connecting again.") }
            try manager.moveItem(at: destination, to: backup)
            movedExisting = true
        }
        do {
            try manager.moveItem(at: staging, to: destination)
        } catch {
            if movedExisting {
                do {
                    try manager.moveItem(at: backup, to: destination)
                } catch let rollbackError {
                    throw Failure(message: "Repository snapshot publication failed and rollback failed: \(rollbackError.localizedDescription)")
                }
            }
            throw error
        }
        if provenance == .development { try? AppStoragePaths.excludeFromBackup(destination) }
        if movedExisting {
            do {
                try manager.removeItem(at: backup)
            } catch {
                Log.service.warning("Repository.snapshot backup cleanup failed error=\(error.localizedDescription)")
            }
        }
        Log.service.info("Repository.snapshot installed provenance=\(provenance.rawValue) id=\(repositoryID) folder=\(destination.lastPathComponent)")
    }

    func repositoryDirectory(_ id: String) -> URL {
        let name = id == Self.localID ? "Local" : configuration.repositories.first { $0.id == id }?.directoryName ?? id
        return repositoriesRoot.appendingPathComponent(name, isDirectory: true)
    }

    nonisolated static func isDirectoryName(_ name: String) -> Bool {
        !name.isEmpty && !name.hasPrefix(".") && name.utf8.count <= 240
            && name.rangeOfCharacter(from: .controlCharacters.union(CharacterSet(charactersIn: "/\\:<>\"|?*"))) == nil
            && name == name.trimmingCharacters(in: .whitespacesAndNewlines.union(CharacterSet(charactersIn: ".")))
    }

    nonisolated static func availableDirectoryName(for name: String, at root: URL, excluding reserved: [String]) throws -> String {
        let invalid = CharacterSet.controlCharacters.union(CharacterSet(charactersIn: "/\\:<>\"|?*"))
        let cleaned = name.components(separatedBy: invalid).filter { !$0.isEmpty }.joined(separator: "-")
            .trimmingCharacters(in: .whitespacesAndNewlines.union(CharacterSet(charactersIn: ".")))
        var base = ""
        for character in cleaned {
            guard base.utf8.count + String(character).utf8.count <= 120 else { break }
            base.append(character)
        }
        base = base.trimmingCharacters(in: .whitespacesAndNewlines.union(CharacterSet(charactersIn: ".-")))
        if base.isEmpty { base = "Repository" }
        let names = try FileManager.default.contentsOfDirectory(atPath: root.path) + reserved + ["Local"]
        let taken = Set(names.map { $0.precomposedStringWithCanonicalMapping.lowercased() })
        var candidate = base
        var suffix = 2
        while taken.contains(candidate.precomposedStringWithCanonicalMapping.lowercased()) {
            candidate = "\(base) \(suffix)"
            suffix += 1
        }
        return candidate
    }

    nonisolated static func isCommitHash(_ value: String) -> Bool {
        value.utf8.count == 40 && value.utf8.allSatisfy { (48...57).contains($0) || (97...102).contains($0) }
    }

    private static func validateOrigin(_ url: URL) throws {
        guard url.scheme == "https", url.host != nil,
              url.user == nil, url.password == nil, url.fragment == nil else {
            throw Failure(message: "Repository URL must use HTTPS without embedded credentials")
        }
    }

    private static func redacted(_ url: URL) -> String {
        guard url.user != nil || url.password != nil,
              var components = URLComponents(url: url, resolvingAgainstBaseURL: false)
        else { return url.absoluteString }
        components.user = nil
        components.password = nil
        return components.url?.absoluteString ?? "repository"
    }
}

nonisolated private final class RepositoryCloneCredential {
    private let origin: URL
    private let token: String
    private var offered = false

    init(origin: URL, token: String) {
        self.origin = origin
        self.token = token
    }

    func clone(to destination: URL) throws {
        try SwiftGitXRuntime.initialize()
        defer { _ = try? SwiftGitXRuntime.shutdown() }
        var options = git_clone_options()
        git_clone_options_init(&options, UInt32(GIT_CLONE_OPTIONS_VERSION))
        options.checkout_opts.checkout_strategy = GIT_CHECKOUT_SAFE.rawValue
        options.fetch_opts.callbacks.credentials = Self.acquire
        options.fetch_opts.callbacks.payload = Unmanaged.passUnretained(self).toOpaque()
        var repository: OpaquePointer?
        let status = withExtendedLifetime(self) {
            git_clone(&repository, origin.absoluteString, destination.path, &options)
        }
        git_repository_free(repository)
        guard status == 0 else {
            let message = git_error_last().flatMap { $0.pointee.message.map { String(cString: $0) } } ?? "Clone failed"
            if status == GIT_EAUTH.rawValue {
                throw Repository.Failure(message: "Access to this repository was denied. Check that the token can read its contents.")
            }
            throw Repository.Failure(message: "\(message) operation=clone code=\(status)")
        }
    }

    private func credential(_ out: UnsafeMutablePointer<UnsafeMutablePointer<git_credential>?>, url: String, allowedTypes: UInt32) -> Int32 {
        guard allowedTypes & GIT_CREDENTIAL_USERPASS_PLAINTEXT.rawValue != 0,
              URL(string: url)?.host() == origin.host(), !offered else {
            Log.service.warning("Repository.credential declined offered=\(offered) allowed=\(allowedTypes)")
            return GIT_EAUTH.rawValue
        }
        offered = true
        return git_credential_userpass_plaintext_new(out, "x-access-token", token)
    }

    private static let acquire: git_credential_acquire_cb = { out, url, _, allowedTypes, payload in
        guard let out, let url, let payload else { return GIT_EAUTH.rawValue }
        return Unmanaged<RepositoryCloneCredential>.fromOpaque(payload).takeUnretainedValue()
            .credential(out, url: String(cString: url), allowedTypes: allowedTypes)
    }
}

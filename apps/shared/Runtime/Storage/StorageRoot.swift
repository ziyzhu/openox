import Foundation
import Observation
import os

@MainActor
@Observable
final class StorageRoot {
    static let shared = StorageRoot()

    private(set) var profiles: [Profile] = [] {
        didSet { profilesRevision &+= 1 }
    }
    @ObservationIgnored private var profilesRevision = 0
    private(set) var unavailableProfiles: [ProfileStore.ExternalRecord] = []
    var unavailableActiveID: UUID? {
        guard let id = storedActiveId, !profiles.contains(where: { $0.id == id }) else { return nil }
        return id
    }
    private(set) var isBusy = false
    private(set) var exportProgress: Double?
    private(set) var migrationProgress: String?
    private(set) var switchEpoch = 0
    private(set) var activeScope: ProfileScope {
        didSet {
            let scope = activeScope
            LogFile.shared.activate(in: scope)
            Self.scopeBox.withLock { $0 = scope }
        }
    }

    nonisolated private static let scopeBox = OSAllocatedUnfairLock<ProfileScope?>(initialState: nil)
    nonisolated static var currentScope: ProfileScope? { scopeBox.withLock { $0 } }

    var scope: ProfileScope { activeScope }
    var activeId: UUID? { activeScope.profileID }
    var root: URL { activeScope.root }
    var active: Profile? { profiles.first { $0.id == activeId } }
    var iCloudAvailable: Bool { cloudDocs != nil }

    @ObservationIgnored private let localDocs: URL
    @ObservationIgnored private let repository = ProfileRepository.shared
    @ObservationIgnored private let profileStore = ProfileStore.shared
    private var cloudDocs: URL?
    var beforeProfileChange: (@MainActor () async throws -> Void)?
    var profileDidChange: (@MainActor () async throws -> Void)?
    var profileDeleted: (@MainActor (UUID) async -> Void)?
    var profileExported: (@MainActor (UUID) throws -> Void)?

    private static let defaultName = "Default"

    private var storedActiveId: UUID? {
        AppStateStore.shared.value.activeProfileID
    }

    var otherProfiles: [Profile] {
        profiles.filter { $0.id != storedActiveId }
    }

    func prefer(_ profile: Profile) throws {
        try storeActiveProfile(profile.id)
    }

    private func storeActiveProfile(_ id: UUID) throws {
        try AppStateStore.shared.update { $0.activeProfileID = id }
    }

    private init() {
        localDocs = ProfileRepository.localDocuments()
        let scope = ProfileScope(profileID: nil, root: localDocs, location: .local)
        activeScope = scope
        Self.scopeBox.withLock { $0 = scope }
        Log.app.info("StorageRoot init local=\(self.localDocs.path) preferred=\(self.storedActiveId?.uuidString ?? "nil")")
    }

    func nameTaken(_ name: String, excluding id: UUID? = nil) -> Bool {
        let stem = ProfileRepository.cleanName(name)
        return profiles.contains { $0.id != id && $0.name.localizedCaseInsensitiveCompare(stem) == .orderedSame }
    }

    private func migrate(_ profile: Profile) async throws -> Profile {
        defer { migrationProgress = nil }
        return try await Task.detached(priority: .userInitiated) {
            try await ProfileMigrator.migrate(profile) { stage in
                guard profile.version != ProfileSchema.current else { return }
                await self.reportMigrationProgress(profile: profile, stage: stage)
            }
        }.value
    }

    private func reportMigrationProgress(profile: Profile, stage: String) {
        migrationProgress = stage
        Log.app.info("StorageRoot.migration profile=\(profile.id) stage=\(stage)")
    }

    func resolve() async throws {
        cloudDocs = await ProfileRepository.cloudDocuments()
        await loadSavedProfiles()
        if let id = unavailableActiveID {
            guard let record = unavailableProfiles.first(where: { $0.id == id }) else { throw StorageMigrationError.activeProfileUnavailable }
            throw StorageMigrationError.externalProfileUnavailable(record.name)
        }
        if profiles.isEmpty, let seeded = await seedDefaultProfile() { profiles = [seeded] }
        guard let chosen = profiles.first(where: { $0.id == storedActiveId }) ?? profiles.first else {
            throw StorageMigrationError.activeProfileUnavailable
        }
        let migrated: Profile
        do { migrated = try await migrate(chosen) }
        catch {
            if (error as? StorageMigrationError)?.requiresUserAction == true { throw error }
            guard let fallback = profiles.first(where: { $0.id != chosen.id && $0.version == ProfileSchema.current }) else { throw error }
            Log.app.error("StorageRoot.resolve deferred id=\(chosen.id) version=\(chosen.version) fallback=\(fallback.id) retry=nextLaunch", error: error)
            migrated = try await migrate(fallback)
        }
        update(migrated.id) { $0 = migrated }
        try await activate(migrated, persist: migrated.id == chosen.id)
        Log.app.info("StorageRoot.resolve profiles=\(self.profiles.count) iCloud=\(self.iCloudAvailable) root=\(self.root.path)")
    }

    func refreshAvailability() async {
        guard !isBusy else { return }
        cloudDocs = await ProfileRepository.cloudDocuments()
        await loadSavedProfiles()
        await reconcileActive()
        Log.app.info("StorageRoot.refreshAvailability profiles=\(self.profiles.count) iCloud=\(self.iCloudAvailable)")
    }

    func revalidateActive() async {
        guard activeId != nil else { return }
        var isDirectory: ObjCBool = false
        let exists = FileManager.default.fileExists(atPath: root.path, isDirectory: &isDirectory)
        guard !(exists && isDirectory.boolValue) else { return }
        Log.app.info("StorageRoot.activeFolderMissing root=\(self.root.path)")
        await loadSavedProfiles()
        await reconcileActive()
    }

    func switchTo(_ profile: Profile) async throws {
        guard !isBusy else { throw RuntimeError.bridge("A Profile operation is already in progress") }
        guard profile.id != activeId else { return }
        let startedAt = Date()
        isBusy = true
        defer { isBusy = false }
        let migrated: Profile
        do { migrated = try await migrate(profile) }
        catch {
            if (error as? StorageMigrationError)?.requiresUserAction == true { throw error }
            Log.app.error("StorageRoot.switch deferred id=\(profile.id) version=\(profile.version) retained=\(self.activeId?.uuidString ?? "none") retry=nextSwitch", error: error)
            return
        }
        Log.app.info("StorageRoot.switch prepared id=\(profile.id) durationMs=\(Int(Date().timeIntervalSince(startedAt) * 1_000))")
        update(migrated.id) { $0 = migrated }
        try await activate(migrated)
        Log.app.info("StorageRoot.switch activated id=\(profile.id) durationMs=\(Int(Date().timeIntervalSince(startedAt) * 1_000))")
        try await publishProfileChange()
        Log.app.info("StorageRoot.switch completed id=\(profile.id) durationMs=\(Int(Date().timeIntervalSince(startedAt) * 1_000))")
    }

    func accessDirectory(_ url: URL) throws { try profileStore.accessDirectory(url) }

    func createProfile(name: String, location: Profile.Location = .local, parent: URL? = nil) async throws {
        guard !isBusy else { throw RuntimeError.bridge("A Profile operation is already in progress") }
        guard let base = parent ?? baseDir(for: location) else { return }
        if parent == nil { try FileManager.default.createDirectory(at: base, withIntermediateDirectories: true) }
        try profileStore.accessDirectory(base)
        isBusy = true
        defer { isBusy = false }
        do {
            let created = try await ProfileMigrator.createFreshProfile(name: name, base: base)
            try profileStore.remember(created)
            profiles.append(created)
            sortProfiles()
            try await activate(created)
            try await publishProfileChange()
        } catch {
            Log.app.error("StorageRoot.create name=\(Self.cleanName(name)) location=\(location.rawValue) failed", error: error)
            throw error
        }
    }

    func exportProfile(_ profile: Profile, named name: String) async throws -> URL {
        guard !isBusy else { throw RuntimeError.bridge("A Profile operation is already in progress") }
        isBusy = true
        defer { isBusy = false }
        exportProgress = 0.02
        defer { exportProgress = nil }
        let active = profile.id == activeId
        do {
            if active { try await beforeProfileChange?() }
            LogFile.shared.synchronize()
            FileStaging.cleanupStale(in: FileManager.default.temporaryDirectory, prefix: "profile-export", olderThan: 3600)
            let parent = try FileStaging.createDirectory(in: FileManager.default.temporaryDirectory, prefix: "profile-export")
            let folder = parent.appendingPathComponent(FileStore.sanitizedFilename(name), isDirectory: true)
            do {
                try await DurableProfileStore.shared.exportProfile(profile, to: folder) { progress in
                    Task { @MainActor in
                        guard let current = self.exportProgress else { return }
                        self.exportProgress = max(current, progress)
                    }
                }
            } catch {
                FileStaging.cleanup(parent, operation: "profile-export")
                throw error
            }
            if active { try await profileDidChange?() }
            return folder
        } catch {
            if active { try? await profileDidChange?() }
            Log.app.error("StorageRoot.export failed profile=\(profile.id)", error: error)
            throw error
        }
    }

    func locateProfile(at url: URL, expectedID: UUID) throws {
        let profile = try profileStore.open(url, local: localDocs, cloud: cloudDocs)
        guard profile.id == expectedID else { throw RuntimeError.bridge("Choose the original folder for this Profile. The selected folder belongs to a different Profile.") }
        try profileStore.remember(profile)
        profiles.removeAll { $0.id == profile.id }
        profiles.append(profile)
        unavailableProfiles.removeAll { $0.id == profile.id }
        sortProfiles()
    }

    func openProfile(at url: URL, expectedID: UUID? = nil) async throws -> Profile {
        guard !isBusy else { throw RuntimeError.bridge("A Profile operation is already in progress") }
        isBusy = true
        defer { isBusy = false }
        do {
            let opened = try profileStore.open(url, local: localDocs, cloud: cloudDocs)
            guard expectedID == nil || opened.id == expectedID else {
                throw RuntimeError.bridge("Choose the original folder for this Profile. The selected folder belongs to a different Profile.")
            }
            let migrated = try await migrate(opened)
            try profileStore.remember(migrated)
            unavailableProfiles.removeAll { $0.id == migrated.id }
            if let index = profiles.firstIndex(where: { $0.id == migrated.id }) {
                profiles[index] = migrated
            } else {
                profiles.append(migrated)
            }
            sortProfiles()
            try await activate(migrated)
            try await publishProfileChange()
            Log.app.info("StorageRoot.open id=\(migrated.id) name=\(migrated.name)")
            return migrated
        } catch {
            Log.app.error("StorageRoot.open name=\(url.lastPathComponent) failed", error: error)
            throw error
        }
    }

    func syncSecrets(of profile: Profile) throws {
        do { try profileExported?(profile.id) }
        catch {
            Log.app.error("StorageRoot.export secretsNotSynced profile=\(profile.id)", error: error)
            throw error
        }
    }

    func moveProfile(_ profile: Profile, to parent: URL) async throws -> [String: String] {
        guard !isBusy else { throw RuntimeError.bridge("A Profile operation is already in progress") }
        try profileStore.accessDirectory(parent)
        isBusy = true
        defer { isBusy = false }
        let active = activeId == profile.id
        do {
            if active { try await beforeProfileChange?() }
            try await DurableProfileStore.shared.close(in: ProfileScope(profileID: profile.id, root: profile.url, location: profile.location))
            if active { LogFile.shared.suspend(in: activeScope) }
            let (copied, inventory) = try await Task.detached(priority: .userInitiated) { try ProfileMigrator.copyProfile(profile, to: parent) }.value
            let prepared = try await migrate(copied)
            try profileStore.remember(prepared)
            update(profile.id) { $0 = prepared }
            if active {
                try await activate(prepared, previousProfileClosed: true)
                try await publishProfileChange()
            }
            Log.app.info("StorageRoot.move copied id=\(profile.id) originalRetained=true")
            return inventory
        } catch {
            if let current = profiles.first(where: { $0.id == profile.id }), current.url != profile.url {
                try? profileStore.remember(profile)
                update(profile.id) { $0 = profile }
                if active { try? await activate(profile) }
            }
            if active { try? await profileDidChange?() }
            if active { LogFile.shared.activate(in: activeScope) }
            Log.app.error("StorageRoot.move failed id=\(profile.id)", error: error)
            throw error
        }
    }

    func removeMovedSource(_ profile: Profile, inventory: [String: String]) async throws {
        guard !isBusy, let current = profiles.first(where: { $0.id == profile.id }),
              current.url.standardizedFileURL != profile.url.standardizedFileURL else {
            throw RuntimeError.bridge("The original folder is still in use.")
        }
        isBusy = true
        defer { isBusy = false }
        try await Task.detached(priority: .userInitiated) { try ProfileMigrator.removeMovedSource(profile, inventory: inventory) }.value
    }

    func rename(_ profile: Profile, to newName: String) async throws {
        guard !isBusy else { throw RuntimeError.bridge("A Profile operation is already in progress") }
        guard profile.location != .external, let base = baseDir(for: profile.location) else { return }
        isBusy = true
        defer { isBusy = false }
        do {
            guard let renamed = try await repository.renameProfile(profile, to: newName, base: base) else { return }
            update(profile.id) { $0 = renamed }
            if profile.id == activeId {
                try await activate(renamed)
                try await publishProfileChange()
            }
            sortProfiles()
        } catch {
            Log.app.error("StorageRoot.rename id=\(profile.id) failed", error: error)
            throw error
        }
    }

    func move(_ profile: Profile, to location: Profile.Location) async throws {
        guard !isBusy else { throw RuntimeError.bridge("A Profile operation is already in progress") }
        guard profile.location != .external,
              location != .external,
              profile.location != location,
              let base = baseDir(for: location) else { return }
        isBusy = true
        defer { isBusy = false }
        do {
            let moved = try await repository.moveProfile(profile, to: location, base: base)
            update(profile.id) { $0 = moved }
            if profile.id == activeId {
                try await activate(moved)
                try await publishProfileChange()
            }
            Log.app.info("StorageRoot.move id=\(profile.id) name=\(moved.name) location=\(location.rawValue)")
        } catch {
            Log.app.error("StorageRoot.move id=\(profile.id) -> \(location.rawValue) failed", error: error)
            throw error
        }
    }

    func remove(_ profile: Profile) async {
        guard !isBusy else { return }
        isBusy = true
        defer { isBusy = false }
        do {
            if profile.location != .external {
                try await repository.deleteProfile(profile)
                await profileDeleted?(profile.id)
            } else {
                if profile.id == activeId { try await beforeProfileChange?() }
                try await DurableProfileStore.shared.close(in: ProfileScope(profileID: profile.id, root: profile.url, location: profile.location))
            }
            try profileStore.remove(profile)
            profiles.removeAll { $0.id == profile.id }
            Log.app.info("StorageRoot.remove id=\(profile.id) name=\(profile.name) location=\(profile.location.rawValue) remaining=\(self.profiles.count)")
            guard profile.id == activeId else { return }
            await fallbackToAnyProfile()
        } catch {
            Log.app.error("StorageRoot.remove id=\(profile.id) failed", error: error)
        }
    }

    static func cleanName(_ name: String) -> String {
        ProfileRepository.cleanName(name)
    }

    private func loadSavedProfiles() async {
        var revision: Int
        var discovered: [Profile]
        repeat {
            revision = profilesRevision
            discovered = await profileStore.profiles(local: localDocs, cloud: cloudDocs)
        } while revision != profilesRevision
        profiles = discovered
        unavailableProfiles = profileStore.unavailable
        sortProfiles()
    }

    private func reconcileActive() async {
        guard let activeId else { return }
        if let current = profiles.first(where: { $0.id == activeId }) {
            if !isActive(current) || current.version != ProfileSchema.current {
                do {
                    let migrated = try await migrate(current)
                    update(migrated.id) { $0 = migrated }
                    try await activate(migrated)
                    try await publishProfileChange()
                } catch {
                    Log.app.error("StorageRoot.reconcile id=\(current.id) failed", error: error)
                }
            }
            return
        }
        Log.app.info("StorageRoot.activeUnavailable id=\(activeId)")
    }

    private func fallbackToAnyProfile() async {
        if let next = profiles.first {
            do {
                let migrated = try await migrate(next)
                update(migrated.id) { $0 = migrated }
                try await activate(migrated)
                try await publishProfileChange()
            } catch {
                Log.app.error("StorageRoot.fallback id=\(next.id) failed", error: error)
            }
        } else if let seeded = await seedDefaultProfile() {
            do {
                let migrated = try await migrate(seeded)
                profiles = [migrated]
                try await activate(migrated)
                try await publishProfileChange()
            } catch { Log.app.error("StorageRoot.seed activation failed", error: error) }
        }
    }

    private func seedDefaultProfile() async -> Profile? {
        let location = Profile.Location.local
        guard let base = baseDir(for: location) else { return nil }
        do {
            let created = try await ProfileMigrator.createFreshProfile(name: Self.defaultName, base: base, unique: true)
            return created
        } catch {
            Log.app.error("StorageRoot.seed name=\(Self.defaultName) location=\(location.rawValue) failed", error: error)
            return nil
        }
    }

    private func publishProfileChange() async throws {
        try await profileDidChange?()
        switchEpoch += 1
    }

    private func activate(_ profile: Profile, previousProfileClosed: Bool = false, persist: Bool = true) async throws {
        let scope = isActive(profile) ? activeScope : ProfileScope(profileID: profile.id, root: profile.url, location: profile.location)
        let changingProfile = activeScope.profileID != nil && activeScope.root != scope.root
        if changingProfile && !previousProfileClosed { try await beforeProfileChange?() }
        do {
            if changingProfile && !previousProfileClosed { try await DurableProfileStore.shared.close(in: activeScope) }
            _ = try await DurableProfileStore.shared.session(in: scope)
            if persist { try storeActiveProfile(profile.id) }
        } catch {
            if changingProfile { try? await profileDidChange?() }
            throw error
        }
        activeScope = scope
        sortProfiles()
        Log.app.info("StorageRoot.activate id=\(profile.id) name=\(profile.name) location=\(profile.location.rawValue) root=\(self.root.path)")
    }

    private func baseDir(for location: Profile.Location) -> URL? {
        switch location {
        case .local: ProfileIO.publicProfiles
        case .iCloud: cloudDocs
        case .external: nil
        }
    }

    private func update(_ id: UUID, _ mutate: (inout Profile) -> Void) {
        guard let index = profiles.firstIndex(where: { $0.id == id }) else { return }
        mutate(&profiles[index])
    }

    private func isActive(_ profile: Profile) -> Bool {
        activeId == profile.id && root.standardizedFileURL == profile.url.standardizedFileURL
    }

    @discardableResult
    private func publish(_ profile: Profile) -> ProfileScope {
        guard !isActive(profile) else { return activeScope }
        let scope = ProfileScope(profileID: profile.id, root: profile.url, location: profile.location)
        activeScope = scope
        return scope
    }

    private func sortProfiles() {
        profiles.sort {
            let firstIsActive = $0.id == activeId
            let secondIsActive = $1.id == activeId
            if firstIsActive != secondIsActive { return firstIsActive }
            return $0.name.localizedCaseInsensitiveCompare($1.name) == .orderedAscending
        }
    }
}

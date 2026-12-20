import Foundation

actor ProfileRepository {
    static let shared = ProfileRepository()
    nonisolated let debugSaveGate = ProfileRepositorySaveGate()
    private var deleted: [ProfileScope: Set<ConversationID>] = [:]
    private var savedTranscript: (scope: ProfileScope, id: ConversationID, latestEntryID: Int, data: Data)?
    var loadedSkills: [ProfileScope: (files: [DurableProfileFile], skills: [Skill])] = [:]

    nonisolated static func localDocuments() -> URL {
        (try? FileManager.default.url(for: .documentDirectory, in: .userDomainMask, appropriateFor: nil, create: true)) ?? FileManager.default.temporaryDirectory
    }

    nonisolated static func cloudDocuments() async -> URL? {
        #if targetEnvironment(simulator)
        guard !SimEnv.iCloudDisabled else { return nil }
        #endif
        return await Task.detached {
            let started = Date()
            let url = FileManager.default.url(forUbiquityContainerIdentifier: AppConfiguration.iCloudContainerIdentifier)?.appendingPathComponent("Documents")
            Log.app.info("ProfileRepository.cloudDocuments available=\(url != nil) ms=\(Int(Date().timeIntervalSince(started) * 1_000))")
            return url
        }.value
    }

    nonisolated static func cleanName(_ name: String) -> String {
        let value = name.components(separatedBy: CharacterSet(charactersIn: "/:")).joined(separator: " ").trimmingCharacters(in: .whitespacesAndNewlines)
        return value.isEmpty ? "Default" : value
    }

    func renameProfile(_ profile: Profile, to name: String, base: URL) async throws -> Profile? {
        let destination = base.appendingPathComponent(Self.cleanName(name))
        guard destination != profile.url else { return nil }
        guard !FileManager.default.fileExists(atPath: destination.path) else { throw ProfileError.nameExists(name) }
        try await relocate(profile, to: destination)
        var renamed = profile; renamed.name = destination.lastPathComponent; renamed.url = destination
        return renamed
    }

    func moveProfile(_ profile: Profile, to location: Profile.Location, base: URL) async throws -> Profile {
        guard location == .local else { throw RuntimeError.bridge("Export/import a closed Profile snapshot instead of synchronizing a live database") }
        let destination = base.appendingPathComponent(profile.name)
        guard !FileManager.default.fileExists(atPath: destination.path) else { throw ProfileError.nameExists(profile.name) }
        try await relocate(profile, to: destination)
        var moved = profile; moved.url = destination; moved.location = location
        return moved
    }

    private func relocate(_ profile: Profile, to destination: URL) async throws {
        let scope = ProfileScope(profileID: profile.id, root: profile.url, location: profile.location)
        try await DurableProfileStore.shared.close(in: scope)
        LogFile.shared.suspend(in: scope)
        do {
            try FileManager.default.moveItem(at: profile.url, to: destination)
        } catch {
            if StorageRoot.currentScope?.profileID == profile.id { LogFile.shared.activate(in: scope) }
            throw error
        }
    }

    func deleteProfile(_ profile: Profile) async throws {
        try await DurableProfileStore.shared.close(in: ProfileScope(profileID: profile.id, root: profile.url, location: profile.location))
        let scope = ProfileScope(profileID: profile.id, root: profile.url, location: profile.location)
        LogFile.shared.suspend(in: scope)
        do {
            if FileManager.default.fileExists(atPath: profile.url.path) { try FileManager.default.removeItem(at: profile.url) }
        } catch {
            if StorageRoot.currentScope?.profileID == profile.id { LogFile.shared.activate(in: scope) }
            throw error
        }
        let predecessor = ProfileIO.stateDirectory(profile.id)
        if FileManager.default.fileExists(atPath: predecessor.path) { try FileManager.default.removeItem(at: predecessor) }
        deleted = deleted.filter { $0.key.profileID != profile.id }
    }

    func file(named name: String, in scope: ProfileScope) throws -> URL {
        try requireProfile(in: scope)
        guard name == ProfileIO.configName else { throw RuntimeError.bridge("Profile documents are stored in Pi") }
        return scope.stateRoot.appendingPathComponent(name)
    }

    func readTextFile(named name: String, in scope: ProfileScope) async throws -> String? {
        let list = try await DurableProfileStore.shared.command(scope: scope, value: .object(["action": .string("fileList"), "prefix": .string(name)]))
        guard let files = list.objectValue?["files"]?.arrayValue,
              files.allSatisfy({ $0.objectValue?["path"]?.stringValue != nil }) else { throw RuntimeError.bridge("Invalid Profile file index") }
        guard files.contains(where: { $0.objectValue?["path"]?.stringValue == name }) else { return nil }
        let result = try await DurableProfileStore.shared.command(scope: scope, value: .object(["action": .string("fileRead"), "path": .string(name)]))
        guard let text = result.objectValue?["content"]?.stringValue else { throw RuntimeError.bridge("Profile document is not text") }
        return text
    }

    func writeTextFile(_ text: String, named name: String, in scope: ProfileScope) async throws {
        _ = try await DurableProfileStore.shared.command(scope: scope, value: .object(["action": .string("fileWrite"), "path": .string(name), "text": .string(text)]))
    }

    private func requireProfile(in scope: ProfileScope) throws {
        guard let id = scope.profileID, let manifest = ProfileIO.readConfig(at: scope.root), manifest.id == id, manifest.version == ProfileSchema.current else {
            throw RuntimeError.bridge("Profile scope is not prepared")
        }
    }

    func conversationSummaries(in scope: ProfileScope) async -> [ConversationMeta] {
        do {
            var result: [ConversationMeta] = []
            var cursor: JSONValue = .null
            repeat {
                let page = try await conversationSummaryPage(in: scope, limit: 100, after: cursor)
                result += page.summaries
                cursor = page.next
            } while cursor != .null
            return result
        } catch { Log.session.error("ProfileRepository.list failed", error: error); return [] }
    }

    func conversationSummaryPage(in scope: ProfileScope, limit: Int, after cursor: JSONValue) async throws -> (summaries: [ConversationMeta], next: JSONValue) {
        let page = try await DurableProfileStore.shared.command(scope: scope, value: .object(["action": .string("applicationList"), "limit": .int(limit), "listCursor": cursor]))
        let summaries = try (page.objectValue?["items"]?.arrayValue ?? []).compactMap { try summary($0, in: scope) }
            .filter { deleted[scope]?.contains(ConversationID($0.id)) != true }
        return (summaries, page.objectValue?["next"] ?? .null)
    }

    func conversationSummary(_ id: ConversationID, in scope: ProfileScope) async -> ConversationMeta? {
        guard deleted[scope]?.contains(id) != true else { return nil }
        do {
            let reference = try DurableProfileStore.shared.reference(for: id, in: scope)
            let found = try await DurableProfileStore.shared.command(scope: scope, value: .object(["action": .string("applicationSummary"), "reference": reference.value]))
            return try found.objectValue?["item"].flatMap { try summary($0, in: scope) }
        } catch { Log.session.error("ProfileRepository.summary conversation=\(id) failed", error: error); return nil }
    }

    private func summary(_ item: JSONValue, in scope: ProfileScope) throws -> ConversationMeta? {
        guard let fields = item.objectValue, let value = fields["reference"] else { return nil }
        var meta = try decodeMeta(fields, reference: try decodeReference(value, scope: scope), scope: scope)
        meta.lastUserMessageAt = fields["lastMessageAt"]?.doubleValue.map { Date(timeIntervalSince1970: $0 / 1_000) }
        return meta
    }

    func loadConversation(_ id: ConversationID, in scope: ProfileScope, history: ConversationHistoryRequest? = nil,
                          reserving reserved: Set<TurnID> = []) async -> ConversationLoadResult? {
        guard deleted[scope]?.contains(id) != true else { return nil }
        do { return try await load(DurableProfileStore.shared.reference(for: id, in: scope), scope: scope, history: history, reserved: reserved) }
        catch { Log.session.error("ProfileRepository.load conversation=\(id) failed", error: error); return nil }
    }

    private func load(_ reference: DurableConversationReference, scope: ProfileScope, history: ConversationHistoryRequest?,
                      reserved: Set<TurnID>) async throws -> ConversationLoadResult {
        var command: [String: JSONValue] = ["action": .string("applicationLoad"), "reference": reference.value]
        if let history { command["history"] = history.value }
        let clock = ContinuousClock()
        let started = clock.now
        let value = try await DurableProfileStore.shared.command(scope: scope, value: .object(command))
        let commanded = clock.now
        let fields = value.objectValue ?? [:]
        let meta = try decodeMeta(fields, reference: reference, scope: scope)
        let entries = fields["entries"]?.arrayValue ?? []
        let turns = try DurableConversationProjection.turns(from: entries, scope: scope, files: FileDirectoryListing(files: [:]), reserving: reserved)
        let projected = clock.now
        let files = try await fileListing(for: turns, in: scope).files ?? [:]
        let listed = clock.now
        let resolved = turns.map { turn in
            turn.mappingFiles { files[$0.fileName] ?? files[$0.fileName.lowercased()] ?? $0 }
        }
        let older = fields["older"].flatMap { $0 == .null ? nil : $0 }
        if let history {
            Log.session.info("ProfileRepository.load conversation=\(reference.compatibilityID) page=\(history.userTurns.map(String.init) ?? "rest") entries=\(entries.count) turns=\(resolved.count) older=\(older != nil) commandMs=\(Self.milliseconds(commanded - started)) projectMs=\(Self.milliseconds(projected - commanded)) filesMs=\(Self.milliseconds(listed - projected))")
        }
        return ConversationLoadResult(state: ConversationState(meta: meta, turns: resolved, context: nil), needsPersistence: false, older: older)
    }

    private static func milliseconds(_ duration: Duration) -> Int {
        Int(duration.components.seconds * 1_000 + duration.components.attoseconds / 1_000_000_000_000_000)
    }

    private func decodeMeta(_ fields: [String: JSONValue], reference: DurableConversationReference, scope: ProfileScope) throws -> ConversationMeta {
        var metadata = fields["metadata"]?.objectValue ?? [:]
        metadata["id"] = .string(reference.compatibilityID.rawValue.uuidString)
        metadata["schemaVersion"] = .int(ConversationFormat.currentSchemaVersion)
        metadata["createdAt"] = metadata["createdAt"] ?? .double(Date().timeIntervalSinceReferenceDate)
        metadata["attachedServiceDomains"] = metadata["attachedServiceDomains"] ?? .array([])
        metadata["title"] = fields["presentation"]?.objectValue?["title"] ?? .null
        metadata["isFavorite"] = fields["favorite"] ?? .bool(false)
        metadata["hasUnreadResponse"] = fields["unread"] ?? .bool(false)
        let agent = fields["agent"]?.objectValue ?? [:]
        let nativeEffort = metadata["nativeReasoningEffort"].flatMap { $0 == .null ? nil : $0 }
        if let model = agent["model"]?.objectValue, let modelID = model["modelId"]?.stringValue,
           let provider = metadata["nativeProviderID"]?.stringValue ?? model["provider"]?.stringValue {
            metadata["model"] = .object(["providerID": .string(provider), "modelID": .string(modelID),
                "reasoningEffort": nativeEffort ?? agent["thinkingLevel"] ?? .null])
        }
        let decoder = JSONDecoder(); decoder.userInfo[.profileScope] = scope
        var meta = try decoder.decode(ConversationMeta.self, from: Data(JSONValue.object(metadata).jsonString().utf8))
        meta.attachedServiceDomains = ProfileMigrator.retainedServiceDomains(meta.attachedServiceDomains)
        return meta
    }

    func saveConversation(_ request: ConversationSaveRequest, storedTurns: [Turn]? = nil, in scope: ProfileScope) async -> ConversationSaveReceipt {
        await debugSaveGate.pass()
        do {
            let reference = try DurableProfileStore.shared.reference(for: request.conversationID, in: scope)
            let meta: ConversationMeta
            let turns: [Turn]?
            switch request.payload {
            case .metadata(let value): meta = value; turns = nil
            case .conversation(let state): meta = state.meta; turns = state.turns
            }
            let effort = meta.model?.reasoningEffort
            let thinkingLevel = effort.flatMap { ["off", "minimal", "low", "medium", "high", "xhigh", "max"].contains($0) ? $0 : nil }
            var fields = try encoded(meta).objectValue ?? [:]
            for key in ["id", "model", "title", "isFavorite", "hasUnreadResponse"] { fields.removeValue(forKey: key) }
            if let model = meta.model {
                fields["nativeProviderID"] = .string(model.providerID)
                fields["nativeReasoningEffort"] = thinkingLevel == nil ? effort.map(JSONValue.string) ?? .null : .null
            }
            var command: [String: JSONValue] = ["action": .string("applicationSave"), "reference": reference.value,
                "metadata": .object(fields), "title": .string(meta.title ?? ""), "favorite": .bool(meta.isFavorite), "unread": .bool(meta.hasUnreadResponse)]
            if let turns {
                let stored = storedTurns.map { Dictionary(grouping: $0, by: \.id) }
                let changed = turns.filter { stored?[$0.id]?.contains($0) != true }
                command["turns"] = .array(try changed.map(encoded))
                if let stored {
                    command["created"] = .array(changed.filter { stored[$0.id] == nil }.map { .string($0.id.rawValue.uuidString) })
                }
                Log.session.debug("ProfileRepository.save conversation=\(request.conversationID) turns=\(turns.count) changed=\(changed.count) stored=\(stored?.count ?? -1)")
            }
            if let model = meta.model {
                command["agent"] = .object([
                    "model": .object(["provider": .string(model.providerID), "modelId": .string(model.modelID)]),
                    "thinkingLevel": thinkingLevel.map(JSONValue.string) ?? .null,
                ])
            }
            _ = try await DurableProfileStore.shared.command(scope: scope, value: .object(command))
            return ConversationSaveReceipt(saveID: request.saveID, succeeded: true)
        } catch { Log.session.error("ProfileRepository.save conversation=\(request.conversationID) failed", error: error); return ConversationSaveReceipt(saveID: request.saveID, succeeded: false) }
    }

    func deleteConversation(_ id: ConversationID, in scope: ProfileScope) async throws {
        let reference = try DurableProfileStore.shared.reference(for: id, in: scope)
        _ = try await DurableProfileStore.shared.command(scope: scope, value: .object(["action": .string("applicationDelete"), "reference": reference.value]))
        deleted[scope, default: []].insert(id)
    }

    func virtualConversationMetadata(_ id: ConversationID, in scope: ProfileScope, meta: ConversationMeta) throws -> Data {
        let reference = try DurableProfileStore.shared.reference(for: id, in: scope)
        var metadata = try encoded(meta).objectValue ?? [:]
        metadata["workingDirectory"] = .string("conversations/\(reference.conversationID)")
        return Data(JSONValue.object(metadata).jsonString().utf8)
    }

    func virtualConversationTranscript(_ id: ConversationID, in scope: ProfileScope, snapshot: ConversationState? = nil) async throws -> Data {
        if let snapshot { return try Self.transcript(snapshot.turns) }
        let latest = await latestEntryID(id, in: scope)
        if let saved = savedTranscript, let latest, saved.scope == scope, saved.id == id, saved.latestEntryID == latest {
            Log.session.info("ProfileRepository.transcript conversation=\(id) source=cache bytes=\(saved.data.count)")
            return saved.data
        }
        guard let state = await loadConversation(id, in: scope)?.state else { throw RuntimeError.bridge("Conversation unavailable") }
        let data = try Self.transcript(state.turns)
        savedTranscript = latest.map { (scope, id, $0, data) }
        Log.session.info("ProfileRepository.transcript conversation=\(id) source=load bytes=\(data.count) turns=\(state.turns.count)")
        return data
    }

    private func latestEntryID(_ id: ConversationID, in scope: ProfileScope) async -> Int? {
        guard deleted[scope]?.contains(id) != true else { return nil }
        do {
            let reference = try DurableProfileStore.shared.reference(for: id, in: scope)
            let found = try await DurableProfileStore.shared.command(scope: scope, value: .object(["action": .string("applicationSummary"), "reference": reference.value]))
            return found.objectValue?["item"]?.objectValue?["latestEntryID"]?.intValue
        } catch { Log.session.error("ProfileRepository.latestEntry conversation=\(id) failed", error: error); return nil }
    }

    private static func transcript(_ turns: [Turn]) throws -> Data {
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.sortedKeys, .withoutEscapingSlashes]
        var data = Data()
        for turn in turns { data.append(try encoder.encode(turn)); data.append(0x0A) }
        return data
    }

    func virtualConversationFileSizes(_ id: ConversationID, in scope: ProfileScope, snapshot: ConversationState? = nil) async throws -> (metadata: Int, transcript: Int) {
        let loaded = snapshot == nil ? await loadConversation(id, in: scope)?.state : nil
        guard let state = snapshot ?? loaded else { throw RuntimeError.bridge("Conversation unavailable") }
        return (try virtualConversationMetadata(id, in: scope, meta: state.meta).count, try await virtualConversationTranscript(id, in: scope, snapshot: state).count)
    }

    func export(_ state: ConversationState) throws -> Data {
        Data(JSONValue.object(["metadata": try encoded(state.meta), "turns": .array(try state.turns.map(encoded))]).jsonString().utf8)
    }

    func importConversationPackage(_ payload: ConversationPackagePayload, in scope: ProfileScope) async throws -> ConversationState {
        let prepared = try ConversationPackageCodec.prepare(payload)
        let result = try await DurableProfileStore.shared.command(scope: scope, value: .object(["action": .string("conversationCreate"),
            "metadata": .object(["createdAt": .double(payload.header.createdAt.timeIntervalSinceReferenceDate), "attachedServiceDomains": .array([])]),
            "title": .string(String(payload.header.title.prefix(60)))]))
        guard let value = result.objectValue?["reference"] else { throw RuntimeError.bridge("Imported conversation identity missing") }
        let reference = try decodeReference(value, scope: scope)
        do {
            var names: [String: String] = [:], dependencies: [String: String] = [:]
            for (name, source) in prepared.files {
                let file = switch source {
                case .data(let data): try await importFile(data: data, suggestedName: name, in: scope, conversation: reference)
                case .file(let url): try await importFile(contentsOf: url, suggestedName: name, in: scope, conversation: reference)
                }
                names[name.lowercased()] = file.fileName
                dependencies[name.lowercased()] = file.displayName
            }
            let directory = scope.root.appendingPathComponent("conversations/\(reference.conversationID)")
            let materialized = try prepared.materialized(fileNames: names, directory: directory, dependencyNames: dependencies)
            for (name, data) in materialized.files { _ = try await writeFile(data: data, named: name, in: scope) }
            let alias = "ox-native:" + UUID().uuidString
            let entries = try materialized.turns.map { turn -> JSONValue in
                .object(["kind": .string("ox.native.turn"), "data": .object(["turn": try encoded(turn)]),
                    "model": .array(ConversationProjection.makeWireMessages(from: [turn]).map { DurableMessageCodec.message($0, provider: alias, profileID: scope.profileID) })])
            }
            _ = try await DurableProfileStore.shared.command(scope: scope, value: .object([
                "action": .string("conversationPopulate"), "reference": reference.value, "entries": .array(entries),
            ]))
            return try await load(reference, scope: scope, history: nil, reserved: []).state
        } catch {
            do { try await deleteConversation(reference.compatibilityID, in: scope) }
            catch { Log.app.error("ProfileRepository.import cleanup failed conversation=\(reference.conversationID)", error: error) }
            throw error
        }
    }

    private func encoded<T: Encodable>(_ value: T) throws -> JSONValue { try JSONDecoder().decode(JSONValue.self, from: JSONEncoder().encode(value)) }

    private func decodeReference(_ value: JSONValue, scope: ProfileScope) throws -> DurableConversationReference {
        let reference = try JSONDecoder().decode(DurableConversationReference.self, from: Data(value.jsonString().utf8))
        guard reference.profileID == scope.profileID else { throw RuntimeError.bridge("Conversation belongs to another Profile") }
        return reference
    }
}

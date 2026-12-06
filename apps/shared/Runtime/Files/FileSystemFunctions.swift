import CryptoKit
import Foundation

extension Conversation {
    var skillsMount: SkillsMount {
        SkillsMount(repository: repository, scope: scope, manager: serviceManager, session: skillSession)
    }

    private var fileRepository: Repository { serviceManager.fileRepository }

    private func repositoryText(_ id: String, path: [String]) async throws -> String {
        let data = try await fileRepository.readRepositoryFile(id, path: path, profileID: scope.profileID)
        guard let text = String(data: data, encoding: .utf8) else { throw FileError.textNotUTF8 }
        return text
    }

    func fileBackend(operation: String, path: String, arguments: JSONValue) async throws -> JSONValue {
        try requireFileBackendScope()
        if path == "tmp" || path.hasPrefix("tmp/") {
            return .object(["value": try await javaScriptOutputs.operation(operation, path: path)])
        }
        var path = path
        var parts = path.split(separator: "/").map(String.init)
        if parts.count == 3, parts[0] == "conversations", ["conversation.json", "turns.jsonl"].contains(parts[2]) {
            if let id = Int(parts[1]), id >= 0, let profileID = scope.profileID {
                parts[1] = DurableConversationReference(profileID: profileID, conversationID: id).compatibilityID.description
            }
            path = parts.joined(separator: "/")
        }
        let value: JSONValue
        switch operation {
        case "info":
            let location = try await fileSystemLocation(path)
            try await authorizeFileAccess(location, operation: .list)
            if case .conversationMetadata(let id) = location {
                value = .object(["path": .string(path), "name": .string("conversation.json"), "kind": .string("file"),
                    "size": .int(try await virtualConversationMetadata(id).count), "mtimeMs": .int(0), "cloud": .null])
            } else if try await fileSystemIsDirectory(location) {
                _ = try await listFileBackend(path: path)
                value = .object(["path": .string(path), "name": .string(path.split(separator: "/").last.map(String.init) ?? path),
                    "kind": .string("directory"), "size": .int(0), "mtimeMs": .int(0)])
            } else {
                let parent = path.split(separator: "/").dropLast().joined(separator: "/")
                let listing = try await listFileBackend(path: parent.isEmpty ? "." : parent)
                guard listing.count <= 10_000 else { throw RuntimeError.bridge("Directory exceeds entry limit") }
                guard let item = listing.first(where: { $0.objectValue?["path"]?.stringValue == path }),
                      let fields = item.objectValue else {
                    return .object(["error": .object(["code": .string("not_found"), "message": .string("File not found")])])
                }
                value = .object(["path": .string(path), "name": fields["name"] ?? .string(path),
                    "kind": fields["type"] ?? .string("file"), "size": fields["size"] ?? .int(0),
                    "mtimeMs": fields["mtimeMs"] ?? .int(0), "cloud": fields["cloud"] ?? .null])
            }
        case "list":
            let listing = try await listFileBackend(path: path)
            guard listing.count <= 10_000 else { throw RuntimeError.bridge("Directory exceeds entry limit") }
            value = .array(listing.map { item in
                let fields = item.objectValue ?? [:]
                return .object(["path": fields["path"] ?? .null, "name": fields["name"] ?? .null,
                    "kind": fields["type"] ?? .null, "size": fields["size"] == .null ? .int(0) : fields["size"] ?? .int(0),
                    "mtimeMs": fields["mtimeMs"] ?? .int(0), "cloud": fields["cloud"] ?? .null])
            })
        case "read":
            value = try await readFileBackend(path: path, includeImage: arguments.objectValue?["includeImage"]?.boolValue == true)
        case "write":
            let fields = arguments.objectValue
            if let base64 = fields?["base64"]?.stringValue {
                value = try await writeFileBackend(path: path, base64: base64)
            } else {
                guard let content = fields?["content"]?.stringValue else { throw RuntimeError.bridge("Missing file content") }
                value = try await writeFileBackend(path: path, content: content, expected: fields?["expected"]?.stringValue)
            }
        case "mkdir":
            value = try await directoryFileBackend(path: path, recursive: arguments.objectValue?["recursive"]?.boolValue ?? false)
        case "move", "copy":
            guard let destination = arguments.objectValue?["to"]?.stringValue else { throw RuntimeError.bridge("Missing transfer destination") }
            value = try await transferFileBackend(from: path, to: destination, copy: operation == "copy")
        case "rm":
            value = try await removeFileBackend(path: path, recursive: arguments.objectValue?["recursive"]?.boolValue ?? false)
        case "activate":
            let location = try await fileSystemLocation(path)
            guard case .skillFile(let name) = location else { throw RuntimeError.bridge("Invalid skill activation path") }
            let skill = try await skillsMount.activate(named: name)
            activateSkill(name: skill.name, path: skill.filePath, content: skill.content)
            value = .null
        default:
            throw RuntimeError.bridge("Unavailable filesystem backend operation")
        }
        try Task.checkCancellation()
        return .object(["value": value])
    }

    private func requireFileBackendScope() throws {
        try Task.checkCancellation()
        guard StorageRoot.currentScope == scope else { throw RuntimeError.bridge("Filesystem Profile scope is no longer active") }
    }

    private func listFileBackend(path: String) async throws -> [JSONValue] {
        let location = try await fileSystemLocation(path, defaultRoot: true)
        try Task.checkCancellation()
        try await self.authorizeFileAccess(location, operation: .list)
        try requireFileBackendScope()
        guard try await self.fileSystemIsDirectory(location) else { throw VirtualFileSystem.Error.notDirectory(location.path) }
        let items: [JSONValue]
        switch location {
        case .root:
            var rootItems = [
                fileSystemItem(path: "MEMORY.md", type: "file", size: UserMemory.shared.text.utf8.count),
                fileSystemItem(path: "artifacts", type: "directory", size: nil),
                fileSystemItem(path: "skills", type: "directory", size: nil),
                fileSystemItem(path: "repositories", type: "directory", size: nil),
                fileSystemItem(path: "conversations", type: "directory", size: nil),
            ]
            rootItems.append(fileSystemItem(path: "mounts", type: "directory", size: nil))
            rootItems.append(contentsOf: try await resourceFiles().entries().map {
                fileSystemItem(path: $0.path, type: $0.isDirectory ? "directory" : "file", size: $0.size)
            })
            items = rootItems
        case .artifacts:
            items = try await repository.files(in: scope).map {
                fileSystemItem(path: "artifacts/\($0.fileName)", type: "file", size: $0.size)
            }
        case .resource(let path):
            items = try await resourceFiles().entries(under: path).map {
                fileSystemItem(path: $0.path, type: $0.isDirectory ? "directory" : "file", size: $0.size)
            }
        case .skills:
            items = try await skillsMount.entries().map {
                fileSystemItem(path: $0.directoryPath, type: "directory", size: nil)
            }
        case .skill(let name):
            let skill = try await skillsMount.entry(named: name)
            var skillItems = [fileSystemItem(path: skill.filePath, type: "file", size: skill.content.utf8.count)]
            for directory in ["references", "scripts"] where skill.resources.contains(where: { $0.name.hasPrefix(directory + "/") }) {
                skillItems.append(fileSystemItem(path: "\(skill.directoryPath)/\(directory)", type: "directory", size: nil))
            }
            items = skillItems
        case .skillDirectory(let name, let path), .skillResource(let name, let path):
            let skill = try await skillsMount.entry(named: name)
            let prefix = path + "/"
            let children = Set(skill.resources.filter { $0.name.hasPrefix(prefix) }.map { String($0.name.dropFirst(prefix.count).split(separator: "/")[0]) })
            items = children.map { child in
                let relative = prefix + child
                let resource = skill.resources.first { $0.name == relative }
                return fileSystemItem(path: "\(skill.directoryPath)/\(relative)", type: resource == nil ? "directory" : "file", size: resource?.content.utf8.count)
            }
        case .repositories:
            items = serviceManager.repositories.map {
                fileSystemItem(path: "repositories/\($0.id)", type: "directory", size: nil)
            }
        case .repository(let id), .repositoryItem(let id, _):
            let path: [String]
            if case .repositoryItem(_, let components) = location { path = components } else { path = [] }
            items = try await fileRepository.listRepositoryFiles(id, path: path, profileID: scope.profileID).map {
                fileSystemItem(path: location.path + "/" + $0.name, type: $0.isDirectory ? "directory" : "file", size: $0.size)
            }
        case .conversations:
            items = await fileSystemConversationSummaries().map {
                fileSystemItem(path: "conversations/\(ConversationID($0.id))", type: "directory", size: nil)
            }
        case .conversation(let id):
            let sizes = try await repository.virtualConversationFileSizes(
                id,
                in: scope,
                snapshot: await conversationManager?.readableConversationState(id, in: scope)
            )
            items = [
                fileSystemItem(path: "conversations/\(id)/conversation.json", type: "file", size: sizes.metadata),
                fileSystemItem(path: "conversations/\(id)/turns.jsonl", type: "file", size: sizes.transcript),
            ]
        case .files:
            items = DeviceFolderStore.shared.grants(for: scope.profileID).map {
                fileSystemItem(path: "mounts/\($0.id)", type: "directory", size: nil)
            }
        case .deviceFolder, .deviceItem:
            items = try await self.listDeviceFiles(location)
        case .memory, .artifact, .skillFile, .conversationMetadata, .conversationTurns:
            throw VirtualFileSystem.Error.notDirectory(location.path)
        }
        let sorted = items.sorted { lhs, rhs in
            (lhs.objectValue?["path"]?.stringValue ?? "").localizedStandardCompare(
                rhs.objectValue?["path"]?.stringValue ?? ""
            ) == .orderedAscending
        }
        let limit = 10_000
        Log.session.info("bridge.fs.list path=\(location.path) count=\(min(sorted.count, limit)) total=\(sorted.count)")
        return sorted
    }

    private func virtualConversationMetadata(_ id: ConversationID) async throws -> Data {
        let source: String
        let meta: ConversationMeta
        if let held = conversationManager?.readableConversationMeta(id, in: scope) {
            (source, meta) = ("memory", held)
        } else if let saved = await repository.conversationSummary(id, in: scope) {
            (source, meta) = ("summary", saved)
        } else if let loaded = await repository.loadConversation(id, in: scope)?.state.meta {
            (source, meta) = ("history", loaded)
        } else {
            throw RuntimeError.bridge("Conversation unavailable")
        }
        let data = try await repository.virtualConversationMetadata(id, in: scope, meta: meta)
        Log.session.info("bridge.fs.conversationMetadata conversation=\(id) source=\(source) bytes=\(data.count)")
        return data
    }

    private func virtualConversationTranscript(_ id: ConversationID) async throws -> Data {
        try await repository.virtualConversationTranscript(id, in: scope, snapshot: await conversationManager?.readableConversationState(id, in: scope))
    }

    private func fileSystemConversationSummaries() async -> [ConversationMeta] {
        let saved = await repository.conversationSummaries(in: scope)
        let loaded = conversationManager?.readableConversationSummaries(in: scope) ?? []
        return Array(Dictionary(saved.map { ($0.id, $0) } + loaded.map { ($0.id, $0) }, uniquingKeysWith: { _, latest in latest }).values)
    }

    private func readFileBackend(path: String, includeImage: Bool) async throws -> JSONValue {
        let parts = path.split(separator: "/")
        let root = parts.first.map(String.init) ?? ""
        let conversationFile = root == "conversations" && !(parts.count == 3 && ["conversation.json", "turns.jsonl"].contains(String(parts[2])))
        if let route = durableRoute, conversationFile || root == "artifacts" || !VirtualFileSystem.hostRoots.contains(root) || (!isTemporary && root == "MEMORY.md") {
            let record = try await route.session.runtime.command(.object(["action": .string("fileStat"), "path": .string(path), "byPath": .bool(true)]))
            if record.objectValue?["file"] != .null, record.objectValue?["file"] != nil {
                return try await readMediaBackend(path: path, includeImage: includeImage)
            }
        }
        let location = try await fileSystemLocation(path)
        try Task.checkCancellation()
        try await self.authorizeFileAccess(location, operation: .read)
        switch location {
        case .artifact where includeImage, .deviceItem where includeImage:
            return try await readMediaBackend(path: location.path, includeImage: includeImage)
        default:
            break
        }
        let result = try await fileSystemRead(location)
        Log.session.info("bridge.fs.read path=\(location.path) text=\(result.text?.count ?? 0) truncated=\(result.truncated) reader=\(id)")
        return fileSystemReadJSON(path: location.path, result: result)
    }

    private func readMediaBackend(path: String, includeImage: Bool) async throws -> JSONValue {
        let media = try await fileSystemMedia(path: path)
        if includeImage, media.kind == .image, let image = await Task.detached(priority: .userInitiated, operation: {
            try? ImagePreparer.prepare(media.data)
        }).value {
            return .object(["type": .string("image"), "data": .string(image.data.base64EncodedString()),
                "mimeType": .string(image.mimeType), "note": .string("Image read from \(path).")])
        }
        let result = try await Task.detached(priority: .userInitiated) { try media.read() }.value
        let unsupported = media.kind == .image
            ? try ModelPromptRenderer.shared.render(.imageReadGuidance, input: .object(["path": .string(path)])) : result.unsupported
        return fileSystemReadJSON(path: path, result: FileLibrary.Read(text: result.text, truncated: result.truncated, unsupported: unsupported))
    }

    public func attachFileSystem(path: String, purpose: String) async throws -> JSONValue? {
        let webRequest = path.lowercased().hasPrefix("http:") || path.lowercased().hasPrefix("https:")
            ? try WebFetchRequest(url: path) : nil
        let source: String
        if let webRequest { source = webRequest.url.absoluteString }
        else { source = path.hasPrefix("/") ? String(path.dropFirst()) : path }
        let args: JSONValue = .object(["path": .string(source)])
        return try await tracked(Actions.fsAttach, args, purpose: purpose) {
            let attachment: TransientAttachment
            if let webRequest {
                let (_, response) = try await fetchWebResource(webRequest)
                guard response.ok else { throw RuntimeError.bridge("ox.fs.attach: HTTP \(response.status)") }
                attachment = try await Task.detached(priority: .userInitiated) {
                    try WebAttachmentFactory.make(response: response, filename: nil)
                }.value
            } else {
                let media = try await self.fileSystemMedia(path: source)
                let prepared = try await Task.detached(priority: .userInitiated) {
                    try WebAttachmentFactory.make(data: media.data, filename: media.filename, mimeType: media.mimeType)
                }.value
                attachment = TransientAttachment(kind: prepared.kind, mimeType: prepared.mimeType, displayName: prepared.displayName,
                    data: prepared.data, reference: media.reference)
            }
            try Task.checkCancellation()
            try appendTransientAttachment(attachment)
            Log.session.info("bridge.fs.attach path=\(LogPrivacy.text(source)) bytes=\(attachment.data.count) mimeType=\(attachment.mimeType)")
            return attachmentJSON(attachment)
        }
    }

    nonisolated struct FileSystemMedia: Sendable {
        let filename: String
        let mimeType: String
        let kind: FileItem.Kind
        let data: Data
        let reference: String?

        func read() throws -> FileLibrary.Read {
            let textDotfile = kind == .file && filename.hasPrefix(".") && !data.contains(0) && String(data: data, encoding: .utf8) != nil
            return try FileLibrary.read(data: data, kind: textDotfile ? .text : kind, options: .init())
        }

        init(file: FileItem, data: Data, reference: String? = nil) {
            self.init(filename: file.displayName, mimeType: file.mimeType, kind: file.kind, data: data, reference: reference)
        }

        init(filename: String, mimeType: String, kind: FileItem.Kind, data: Data, reference: String?) {
            self.filename = filename
            self.mimeType = mimeType
            self.kind = kind
            self.data = data
            self.reference = reference
        }
    }

    public func messageFile(path: String) async -> FileItem? {
        if let normalized = await messageFilePath(path) {
            if let durable = await durableFile(path: normalized) { return durable.file }
            if let device = await deviceMessageFile(path: normalized) { return device }
        }
        return await remoteMessageFile(path: path)
    }

    private func remoteDownloadPath(_ path: String) -> String? {
        guard remoteAgent?.conversationID != nil, !path.contains(":"), let reference = durableRoute?.reference else { return nil }
        let digest = SHA256.hash(data: Data(path.utf8)).prefix(4).map { String(format: "%02x", $0) }.joined()
        let name = FileStore.sanitizedFilename(URL(fileURLWithPath: path).lastPathComponent)
        return "conversations/\(reference.conversationID)/downloads/\(digest)/\(name)"
    }

    private func storedMessageFile(_ path: String) async -> FileItem? {
        if let normalized = await messageFilePath(path), let file = await durableFile(path: normalized)?.file { return file }
        guard let local = remoteDownloadPath(path) else { return nil }
        return await durableFile(path: local)?.file
    }

    private func remoteMessageFile(path: String) async -> FileItem? {
        guard let local = remoteDownloadPath(path) else { return nil }
        if let durable = await durableFile(path: local) { return durable.file }
        if let pending = remoteDownloads[path] { return await pending.value }
        let task = Task { [weak self] () -> FileItem? in
            guard let self else { return nil }
            let file = await downloadRemote(path: path, to: local)
            remoteDownloads[path] = nil
            if file != nil { filesChanged() }
            return file
        }
        remoteDownloads[path] = task
        return await task.value
    }

    private func downloadRemote(path: String, to local: String) async -> FileItem? {
        guard let binding = remoteAgent, let remoteID = binding.conversationID, let route = durableRoute else { return nil }
        let client = RemoteAgentDirectory.shared.client(for: binding.endpoint)
        let startedAt = ContinuousClock.now
        let staging = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: staging) }
        var offset = 0
        do {
            guard FileManager.default.createFile(atPath: staging.path, contents: nil) else { throw CocoaError(.fileWriteUnknown) }
            var modifiedMs: Int?
            var size = 0
            repeat {
                let chunk = try await client.call("files.read", .object([
                    "id": .string(remoteID), "path": .string(path), "offset": .int(offset),
                ])).objectValue ?? [:]
                guard let total = chunk["size"]?.intValue, let modified = chunk["modifiedMs"]?.intValue,
                      let data = chunk["data"]?.stringValue else { throw RemoteAgentError.invalidResponse("files.read") }
                guard modifiedMs == nil || modifiedMs == modified, total <= FileLimits.storedBytes else {
                    throw RuntimeError.bridge("Remote file changed or is too large")
                }
                modifiedMs = modified
                size = total
                let written = try await Self.appendDownloadChunk(data, to: staging, at: offset)
                guard written > 0 || total == 0 else { throw RemoteAgentError.invalidResponse("files.read") }
                offset += written
            } while offset < size
            _ = try await route.session.runtime.writeFile(contentsOf: staging, path: local)
            Log.session.info("Conversation.remote download id=\(id) bytes=\(size) durationMs=\(TurnLatencyTrace.milliseconds(startedAt.duration(to: .now)))")
            return await durableFile(path: local)?.file
        } catch {
            Log.session.error("Conversation.remote download failed id=\(id) offset=\(offset) error=\(LogPrivacy.text(error.localizedDescription, limit: 200))")
            return nil
        }
    }

    @concurrent
    private nonisolated static func appendDownloadChunk(_ base64: String, to url: URL, at offset: Int) async throws -> Int {
        guard let data = Data(base64Encoded: base64) else { throw CocoaError(.fileReadCorruptFile) }
        let handle = try FileHandle(forWritingTo: url)
        defer { try? handle.close() }
        try handle.seek(toOffset: UInt64(offset))
        try handle.write(contentsOf: data)
        return data.count
    }

    private func messageFilePath(_ path: String) async -> String? {
        guard !path.contains(":") else { return nil }
        _ = try? await durablePreparation?.value
        guard let route = durableRoute,
              let validated = try? await route.session.runtime.command(.object(["action": .string("filesystemValidate"),
                  "operation": .string("read"), "arguments": .object(["path": .string(path), "purpose": .string("Show file")]),
                  "profileID": .string(route.profileID.uuidString), "conversationID": .int(route.conversationID)])) else { return nil }
        return validated.objectValue?["path"]?.stringValue
    }

    private func deviceMessageFile(path: String) async -> FileItem? {
        guard case .deviceItem(let grantID, let components)? = try? await fileSystemLocation(path) else { return nil }
        do {
            let url = try DeviceFolderStore.shared.repositoryRoot(grantID: grantID, relativePath: components, profileId: scope.profileID)
            return FileItem(fileName: path, directory: url.deletingLastPathComponent(), relativePath: url.lastPathComponent, virtualPath: "/" + path)
        } catch {
            Log.session.warning("Conversation.messageFile device grant=\(grantID) error=\(error.localizedDescription)")
            return nil
        }
    }

    func refreshMessageFiles() async {
        let files = await resolveMessageFiles()
        if files != messageFiles {
            Log.session.info("Conversation.messageFiles conversation=\(id) count=\(files.count)")
            messageFiles = files
        }
        guard let folder = await resolveFolderFiles(), folder != folderFiles else { return }
        Log.session.info("Conversation.folderFiles conversation=\(id) count=\(folder.count)")
        folderFiles = folder
    }

    private func resolveFolderFiles() async -> [FileItem]? {
        _ = try? await durablePreparation?.value
        guard let route = durableRoute else { return nil }
        let prefix = "conversations/\(route.conversationID)/"
        var listed: [ProfileRepository.DurableProfileFile] = []
        var cursor: String?
        do {
            repeat {
                let result = try await route.session.runtime.command(.object([
                    "action": .string("fileList"), "prefix": .string(prefix), "limit": .int(200),
                    "fileCursor": cursor.map(JSONValue.string) ?? .null,
                ]))
                guard let values = result.objectValue?["files"]?.arrayValue else { throw CocoaError(.fileReadCorruptFile) }
                listed += try JSONDecoder().decode([ProfileRepository.DurableProfileFile].self, from: JSONEncoder().encode(JSONValue.array(values)))
                cursor = result.objectValue?["next"]?.stringValue
            } while cursor != nil && listed.count < Self.folderFilesLimit
        } catch {
            Log.session.error("Conversation.folderFiles conversation=\(id) error=\(error.localizedDescription)")
            return nil
        }
        let root = route.fileScope?.root ?? scope.root
        return listed
            .filter { file in
                guard file.path.hasPrefix(prefix) else { return false }
                let components = file.path.dropFirst(prefix.count).split(separator: "/")
                return !components.isEmpty && !components.contains { $0.hasPrefix(".") }
                    && !(components.count == 1 && ["conversation.json", "turns.jsonl"].contains(String(components[0])))
            }
            .sorted { $0.mtime > $1.mtime }
            .prefix(Self.folderFilesLimit)
            .map { file in
                FileItem(fileName: file.reference ?? String(file.path.split(separator: "/").last ?? ""), directory: root,
                         relativePath: file.path, virtualPath: "/" + file.path, size: file.size,
                         modifiedAt: Date(timeIntervalSince1970: file.mtime / 1000))
            }
    }

    private func resolveMessageFiles() async -> [FileItem] {
        var paths: [String] = []
        for block in transcript.reversed() {
            guard case .agentContent(let items) = block.kind else { continue }
            for case .text(let text) in items {
                paths += text.matches(of: /\]\(<?([^)>\s]+)>?\)/).compactMap { match in
                    let path = String(match.1).removingPercentEncoding ?? String(match.1)
                    return path.contains(":") || paths.contains(path) ? nil : path
                }
            }
        }
        var files: [FileItem] = []
        for path in paths {
            guard let file = await storedMessageFile(path), file.exists,
                  !files.contains(where: { $0.fileName == file.fileName }) else { continue }
            files.append(file)
        }
        return files
    }

    func durableFile(path: String) async -> (file: FileItem, record: JSONValue)? {
        guard let route = durableRoute,
              let result = try? await route.session.runtime.command(.object(["action": .string("fileStat"), "path": .string(path), "byPath": .bool(true)])),
              let record = result.objectValue?["file"]?.objectValue, record["hidden"]?.boolValue != true,
              let actual = record["path"]?.stringValue, let reference = record["reference"]?.stringValue else { return nil }
        return (FileItem(fileName: reference, directory: route.fileScope?.root ?? scope.root, relativePath: actual, virtualPath: "/" + actual), .object(record))
    }

    func downloadFileData(path: String) async throws -> Data {
        try requireFileBackendScope()
        let root = path.split(separator: "/").first
        guard root != "tmp", root != "services", !(root == "app" && appFilesAvailable) else {
            throw RuntimeError.bridge("This virtual path cannot be downloaded")
        }
        try await requireApproval(action: Actions.fsRead, args: ["path": path], purpose: "Download file")
        try requireFileBackendScope()
        let data: Data
        if let route = durableRoute, let durable = await durableFile(path: path) {
            data = try await route.session.runtime.readFile(durable.record)
        } else {
            let location = try await fileSystemLocation(path)
            switch location {
            case .artifact, .deviceItem:
                data = try await fileSystemMedia(path: path).data
            case .repositoryItem(let id, let components):
                data = try await fileRepository.readRepositoryFile(id, path: components, profileID: scope.profileID)
            default:
                throw RuntimeError.bridge("Download requires a conversation file, Profile file, repository file, or file in a granted folder")
            }
        }
        try requireFileBackendScope()
        guard data.count <= FileLimits.fileBytes else { throw FileError.fileTooLarge(bytes: data.count, limit: FileLimits.fileBytes) }
        return data
    }

    func fileSystemMedia(path: String) async throws -> FileSystemMedia {
        if path.hasPrefix("services/") { return try await serviceFileMedia(path: path) }
        if let route = durableRoute, let durable = await durableFile(path: path) {
            let data = try await route.session.runtime.readFile(durable.record)
            return FileSystemMedia(file: durable.file, data: data, reference: durable.file.fileName)
        }
        let location = try await fileSystemLocation(path)
        try await authorizeFileAccess(location, operation: .read)
        let media: FileSystemMedia
        switch location {
        case .artifact(let name):
            let file = try await repository.file(named: name, in: scope)
            let data = try await repository.readFileData(named: name, in: scope)
            media = FileSystemMedia(file: file, data: data)
        case .deviceItem:
            media = try await withDeviceFile(location, mode: .read) { url in
                let values = try url.resourceValues(forKeys: [.isRegularFileKey, .fileSizeKey])
                guard values.isRegularFile == true else { throw VirtualFileSystem.Error.notFile(location.path) }
                if let size = values.fileSize, size > FileLimits.fileBytes {
                    throw FileError.fileTooLarge(bytes: size, limit: FileLimits.fileBytes)
                }
                let file = try FileHandle(forReadingFrom: url)
                defer { try? file.close() }
                let data = try file.read(upToCount: FileLimits.fileBytes + 1) ?? Data()
                let item = FileItem(fileName: url.lastPathComponent, directory: url.deletingLastPathComponent())
                return FileSystemMedia(file: item, data: data)
            }
        default:
            throw RuntimeError.bridge("Media requires a Profile file or a file inside a folder granted to this Profile: \(location.path)")
        }
        guard media.data.count <= FileLimits.fileBytes else {
            throw FileError.fileTooLarge(bytes: media.data.count, limit: FileLimits.fileBytes)
        }
        try Task.checkCancellation()
        guard StorageRoot.currentScope == scope else { throw RuntimeError.bridge("File media belongs to a stale Profile scope") }
        return media
    }

    private func writeFileBackend(path: String, content: String, expected: String?) async throws -> JSONValue {
        let location = try await fileSystemLocation(path)
        try Task.checkCancellation()
        try await self.requireWritableFileContext(location, action: Actions.fsWrite)
        try await self.authorizeFileAccess(location, operation: .write)
        let item = try await self.fileMutationCoordinator.perform(key: self.fileMutationKey(location)) {
            try Task.checkCancellation()
            if let expected, case .deviceItem = location {
                return try await self.writeFileSystem(location, content: content, expected: expected)
            }
            if let expected, try await self.fileSystemUTF8Text(location) != expected {
                throw OxFunctionError(code: "file_changed", message: "File changed after reading: \(path)", recovery: "Read the file again with the read tool, then rebuild the edit from the current content.")
            }
            try Task.checkCancellation()
            return try await self.writeFileSystem(location, content: content)
        }
        Log.session.info("bridge.fs.write path=\(location.path) bytes=\(content.utf8.count)")
        return item
    }

    private func writeFileBackend(path: String, base64: String) async throws -> JSONValue {
        let location = try await fileSystemLocation(path)
        guard base64.utf8.count <= (FileLimits.fileBytes + 2) / 3 * 4, let data = Data(base64Encoded: base64) else {
            throw RuntimeError.bridge("Invalid or oversized file Base64")
        }
        try await requireWritableFileContext(location, action: Actions.fsWrite)
        try await authorizeFileAccess(location, operation: .write)
        try await fileMutationCoordinator.perform(key: fileMutationKey(location)) {
            switch location {
            case .repositoryItem(let id, let path):
                try await self.fileRepository.writeRepositoryFile(id, path: path, data: data)
            case .deviceItem:
                try await self.writeDeviceFile(location, data: data)
            default:
                throw VirtualFileSystem.Error.unsupportedMutation(location.path)
            }
        }
        Log.session.info("bridge.fs.write path=\(location.path) bytes=\(data.count) binary=true")
        return fileSystemItem(path: location.path, type: "file", size: data.count)
    }

    private func directoryFileBackend(path: String, recursive: Bool) async throws -> JSONValue {
        let location = try await fileSystemLocation(path)
        if case .repositoryItem(let id, let path) = location {
            try await requireWritableFileContext(location, action: Actions.fsMkdir)
            try await fileRepository.createRepositoryDirectory(id, path: path, recursive: recursive)
            return .null
        }
        guard case .deviceItem = location else {
            guard try await fileSystemIsDirectory(location) else { throw VirtualFileSystem.Error.unsupportedMutation(location.path) }
            _ = try await listFileBackend(path: path)
            return .null
        }
        try await requireWritableFileContext(location, action: Actions.fsMkdir)
        try await authorizeFileAccess(location, operation: .write)
        try await fileMutationCoordinator.perform(key: fileMutationKey(location)) {
            try await self.withDeviceFile(location, mode: .write) { url in
                try FileManager.default.createDirectory(at: url, withIntermediateDirectories: recursive)
            }
        }
        Log.session.info("bridge.fs.mkdir path=\(location.path) recursive=\(recursive)")
        return .null
    }

    private func transferFileBackend(from path: String, to destinationPath: String, copy: Bool) async throws -> JSONValue {
        let source = try await fileSystemLocation(path)
        let destination = try await fileSystemLocation(destinationPath)
        if copy, case .skill(let from) = source, case .skill(let to) = destination {
            let saved = try await skillsMount.copy(from: from, to: to)
            refreshUserSkills()
            Log.session.info("bridge.fs.skill.copy source=\(from) name=\(saved.name) services=\(saved.services.count) files=\((saved.resources?.count ?? 0) + 1)")
            return .null
        }
        if case .repositoryItem(let sourceID, let from) = source, case .repositoryItem(let destinationID, let to) = destination {
            try await requireWritableFileContext(destination, action: copy ? Actions.fsCopy : Actions.fsMove)
            try await fileRepository.transferRepositoryFile(from: sourceID, path: from, to: destinationID, destinationPath: to, copy: copy, profileID: scope.profileID)
            return .null
        }
        guard case .deviceItem(let grantID, let from) = source, case .deviceItem(let destinationID, let to) = destination else {
            throw VirtualFileSystem.Error.unsupportedMutation(source.path)
        }
        guard grantID == destinationID else { throw VirtualFileSystem.Error.crossFolderTransfer(source.path) }
        guard !to.map({ $0.lowercased() }).starts(with: from.map { $0.lowercased() }) else { throw VirtualFileSystem.Error.intoSourceTree(destination.path) }
        try await requireWritableFileContext(destination, action: copy ? Actions.fsCopy : Actions.fsMove)
        try await authorizeFileAccess(source, operation: copy ? .read : .write)
        try await authorizeFileAccess(destination, operation: .write)
        try await fileMutationCoordinator.perform(key: fileMutationKey(source)) {
            try await DeviceFolderStore.shared.transfer(grantID: grantID, from: from, to: to, profileId: self.scope.profileID, copy: copy)
        }
        Log.session.info("bridge.fs.transfer from=\(source.path) to=\(destination.path) copy=\(copy)")
        return .null
    }

    private func removeFileBackend(path: String, recursive: Bool) async throws -> JSONValue {
        let location = try await fileSystemLocation(path)
        try Task.checkCancellation()
        try await requireWritableFileContext(location, action: Actions.fsRm)
        try await authorizeFileAccess(location, operation: .delete)
        if case .skill(let name) = location {
            guard recursive else { throw VirtualFileSystem.Error.notEmpty(location.path) }
            try await skillsMount.delete(name: name)
            refreshUserSkills()
            Log.session.info("bridge.fs.skill.delete name=\(name)")
            return .object(["path": .string(location.path), "deleted": .bool(true)])
        }
        if case .repositoryItem(let id, let path) = location {
            try await fileMutationCoordinator.perform(key: fileMutationKey(location)) {
                try await self.fileRepository.removeRepositoryFile(id, path: path, recursive: recursive)
            }
            return .object(["path": .string(location.path), "deleted": .bool(true)])
        }
        guard case .deviceItem = location else { throw VirtualFileSystem.Error.unsupportedMutation(location.path) }
        try await fileMutationCoordinator.perform(key: fileMutationKey(location)) {
            try await self.withDeviceFile(location, mode: .delete) { url in
                let values = try url.resourceValues(forKeys: [.isRegularFileKey, .isDirectoryKey])
                guard values.isRegularFile == true || values.isDirectory == true else {
                    throw VirtualFileSystem.Error.unsupportedMutation(location.path)
                }
                if values.isDirectory == true, !recursive,
                   try !FileManager.default.contentsOfDirectory(at: url, includingPropertiesForKeys: nil).isEmpty {
                    throw VirtualFileSystem.Error.notEmpty(location.path)
                }
                try FileManager.default.trashItem(at: url, resultingItemURL: nil)
            }
        }
        Log.session.info("bridge.fs.rm path=\(location.path) recursive=\(recursive) trashed=true")
        return .object(["path": .string(location.path), "deleted": .bool(true)])
    }

    private enum FileAccessOperation: String {
        case list
        case read
        case search
        case write
        case edit
        case delete

    }

    private func authorizeFileAccess(
        _ location: VirtualFileSystem.Location,
        operation: FileAccessOperation
    ) async throws {
        switch location.area {
        case .files:
            break
        case .deviceFolder(let id):
            _ = try DeviceFolderStore.shared.requireGrant(id, profileId: scope.profileID)
        case .root, .memory, .artifacts, .resources, .skills, .repositories, .conversations:
            return
        }
        try requireFileBackendScope()
        Log.session.info("Conversation.fileAccess profile=\(scope.profileID?.uuidString ?? "temporary") operation=\(operation.rawValue) path=\(location.path)")
    }

    func requireWritableFileAction(_ action: String, args: Any?) async throws {
        guard [Actions.fsWrite, Actions.fsEdit, Actions.fsRm].contains(action),
              let path = (args as? [String: Any])?["path"] as? String else { return }
        let root = path.split(separator: "/").first.map(String.init) ?? ""
        if ["MEMORY.md", "skills", "repositories", "mounts", "files"].contains(root) {
            try await requireWritableFileContext(fileSystemLocation(path), action: action)
        } else if !isTemporary || durableRoute?.fileScope == nil {
            try requireProfileMutation(action)
        }
    }

    private func requireWritableFileContext(_ location: VirtualFileSystem.Location, action: String) async throws {
        switch location {
        case .skill(let name), .skillFile(let name), .skillResource(let name, _):
            try await skillsMount.requireWritable(name: name, path: location.path)
        case .resource, .skillDirectory:
            throw VirtualFileSystem.Error.unsupportedMutation(location.path)
        case .repositoryItem(let id, let path):
            try await fileRepository.requireWritableRepository(id, path: path)
            return
        case .repositories, .repository, .conversations, .conversation, .conversationMetadata, .conversationTurns:
            throw VirtualFileSystem.Error.unsupportedMutation(location.path)
        default:
            break
        }
        switch location.area {
        case .files, .deviceFolder:
            return
        case .root, .memory, .artifacts, .resources, .skills, .repositories, .conversations:
            try requireProfileMutation(action)
        }
    }

    private func fileSystemIsDirectory(_ location: VirtualFileSystem.Location) async throws -> Bool {
        switch location {
        case .resource(let path):
            return try await resourceFiles().isDirectory(path)
        case .skillResource(let name, let path):
            return try await skillsMount.entry(named: name).resources.contains { $0.name.hasPrefix(path + "/") }
        case .repositoryItem(let id, let path):
            return try await fileRepository.repositoryFileIsDirectory(id, path: path, profileID: scope.profileID)
        case .deviceItem:
            return try await withDeviceFile(location, mode: .read) { url in
                try url.resourceValues(forKeys: [.isDirectoryKey]).isDirectory == true
            }
        default:
            return location.isDirectory
        }
    }

    private func fileMutationKey(_ location: VirtualFileSystem.Location) -> String {
        let path = location.path.lowercased()
        if case .repositoryItem = location { return "repositories:\(path)" }
        switch location.area {
        case .files, .deviceFolder:
            return "files:\(path)"
        case .root, .memory, .artifacts, .resources, .skills, .repositories, .conversations:
            return "profile:\(scope.root.standardizedFileURL.path.lowercased()):\(path)"
        }
    }

    private func deviceFileParts(_ location: VirtualFileSystem.Location) throws -> (String, [String]) {
        switch location {
        case .deviceFolder(let id): return (id, [])
        case .deviceItem(let id, let components): return (id, components)
        default: throw VirtualFileSystem.Error.invalidPath(location.path)
        }
    }

    private func withDeviceFile<T: Sendable>(
        _ location: VirtualFileSystem.Location,
        mode: DeviceFolderStore.AccessMode,
        _ body: @escaping @Sendable (URL) throws -> T
    ) async throws -> T {
        let (id, components) = try deviceFileParts(location)
        return try await DeviceFolderStore.shared.coordinate(
            grantID: id,
            relativePath: components,
            profileId: scope.profileID,
            mode: mode,
            body
        )
    }

    private func listDeviceFiles(_ location: VirtualFileSystem.Location) async throws -> [JSONValue] {
        try await withDeviceFile(location, mode: .read) { directory in
            let keys: Set<URLResourceKey> = [
                .isDirectoryKey, .isRegularFileKey, .fileSizeKey, .isSymbolicLinkKey, .contentModificationDateKey,
                .isUbiquitousItemKey, .ubiquitousItemDownloadingStatusKey, .ubiquitousItemIsDownloadingKey,
                .ubiquitousItemIsUploadingKey, .ubiquitousItemHasUnresolvedConflictsKey,
                .ubiquitousItemDownloadingErrorKey, .ubiquitousItemUploadingErrorKey,
            ]
            let urls = try FileManager.default.contentsOfDirectory(
                at: directory,
                includingPropertiesForKeys: Array(keys),
                options: []
            )
            return try urls.compactMap { url in
                let values = try url.resourceValues(forKeys: keys)
                guard values.isSymbolicLink != true else { return nil }
                let path = location.path + "/" + url.lastPathComponent
                if values.isDirectory == true { return self.fileSystemItem(path: path, type: "directory", size: nil) }
                if values.isRegularFile == true {
                    return self.fileSystemItem(
                        path: path,
                        type: "file",
                        size: values.fileSize,
                        modified: values.contentModificationDate,
                        cloud: Self.cloudStatus(values)
                    )
                }
                return nil
            }
        }
    }

    private func fileSystemRead(_ location: VirtualFileSystem.Location) async throws -> FileLibrary.Read {
        try requireFileBackendScope()
        switch location {
        case .memory:
            return try fileSystemTextRead(UserMemory.shared.text)
        case .artifact(let name):
            let file = try await repository.file(named: name, in: scope)
            return try await Task.detached(priority: .userInitiated) {
                try FileLibrary.read(file, options: .init())
            }.value
        case .resource(let path):
            return try fileSystemTextRead(await resourceFiles().text(path))
        case .skillFile(let name):
            let skill = try await skillsMount.entry(named: name)
            return try fileSystemTextRead(skill.content)
        case .skillResource(let name, let referenceName):
            let reference = try await skillsMount.resource(skill: name, path: referenceName)
            return try fileSystemTextRead(reference.content)
        case .repositoryItem(let id, let path):
            return try fileSystemTextRead(try await repositoryText(id, path: path))
        case .conversationMetadata(let id):
            let data = try await virtualConversationMetadata(id)
            return try fileSystemTextRead(String(decoding: data, as: UTF8.self))
        case .conversationTurns(let id):
            let data = try await virtualConversationTranscript(id)
            return try fileSystemTextRead(String(decoding: data, as: UTF8.self))
        case .deviceItem:
            let media = try await fileSystemMedia(path: location.path)
            let result = try await Task.detached(priority: .userInitiated) {
                try media.read()
            }.value
            let unsupported: String?
            switch media.kind {
            case .image:
                unsupported = try ModelPromptRenderer.shared.render(.imageReadGuidance, input: .object(["path": .string(location.path)]))
            default:
                unsupported = result.unsupported
            }
            return FileLibrary.Read(text: result.text, truncated: result.truncated, unsupported: unsupported)
        case .root, .artifacts, .skills, .skill, .skillDirectory, .repositories, .repository, .conversations, .conversation, .files, .deviceFolder:
            throw VirtualFileSystem.Error.notFile(location.path)
        }
    }

    private func fileSystemTextRead(_ text: String) throws -> FileLibrary.Read {
        try FileLibrary.read(data: Data(text.utf8), kind: .text, options: .init(maxBytes: FileLimits.fileBytes))
    }

    private func fileSystemUTF8Text(_ location: VirtualFileSystem.Location) async throws -> String {
        try requireFileBackendScope()
        switch location {
        case .memory:
            return UserMemory.shared.text
        case .artifact(let name):
            let file = try await repository.file(named: name, in: scope)
            guard file.exists else { throw FileError.missing(name) }
            let data = try await Task.detached(priority: .userInitiated) {
                try Data(contentsOf: file.fileURL)
            }.value
            guard data.count <= FileLimits.textBytes else {
                throw FileError.textTooLarge(bytes: data.count, limit: FileLimits.textBytes)
            }
            guard let text = String(data: data, encoding: .utf8) else { throw FileError.textNotUTF8 }
            return text
        case .resource(let path):
            return try await resourceFiles().text(path)
        case .skillFile(let name):
            return try await skillsMount.entry(named: name).content
        case .skillResource(let name, let referenceName):
            return try await skillsMount.resource(skill: name, path: referenceName).content
        case .repositoryItem(let id, let path):
            return try await repositoryText(id, path: path)
        case .conversationMetadata(let id):
            return String(decoding: try await virtualConversationMetadata(id), as: UTF8.self)
        case .conversationTurns(let id):
            return String(decoding: try await virtualConversationTranscript(id), as: UTF8.self)
        case .deviceItem:
            return try await withDeviceFile(location, mode: .read) { url in
                let data = try Data(contentsOf: url)
                guard data.count <= FileLimits.textBytes else {
                    throw FileError.textTooLarge(bytes: data.count, limit: FileLimits.textBytes)
                }
                guard let text = String(data: data, encoding: .utf8) else { throw FileError.textNotUTF8 }
                return text
            }
        case .root, .artifacts, .skills, .skill, .skillDirectory, .repositories, .repository, .conversations, .conversation, .files, .deviceFolder:
            throw VirtualFileSystem.Error.notFile(location.path)
        }
    }

    private func writeFileSystem(
        _ location: VirtualFileSystem.Location,
        content: String,
        expected: String? = nil
    ) async throws -> JSONValue {
        try requireFileBackendScope()
        let data = Data(content.utf8)
        let limit = location == .memory ? 512 * 1024 : FileLimits.textBytes
        guard data.count <= limit else {
            throw FileError.textTooLarge(bytes: data.count, limit: limit)
        }
        switch location {
        case .resource:
            throw VirtualFileSystem.Error.unsupportedMutation(location.path)
        case .memory:
            UserMemory.shared.text = content
            return fileSystemItem(path: location.path, type: "file", size: data.count)
        case .artifact(let name):
            let file = try await repository.writeFile(data: data, named: name, in: scope)
            embedFile(file)
            return fileSystemItem(path: "artifacts/\(file.fileName)", type: "file", size: file.size ?? data.count)
        case .skillFile(let name):
            try await skillsMount.requireWritable(name: name, path: location.path)
            var content = try SkillFiles.parsed(content, directoryName: name)
            content.resources = try? await skillsMount.entry(named: name).skill.resources
            let saved = try await skillsMount.save(content)
            refreshUserSkills()
            embedSkill(saved)
            let serialized = SkillFiles.serialize(saved)
            return fileSystemItem(path: "skills/\(saved.name)/SKILL.md", type: "file", size: serialized.utf8.count)
        case .skillResource(let name, let path):
            guard SkillFiles.isResourcePath(path) else { throw SkillError.invalidPackage }
            var skill = try await skillsMount.entry(named: name).skill
            var resources = skill.resources ?? [:]
            resources[path] = content
            skill.resources = resources
            _ = try await skillsMount.save(skill)
            return fileSystemItem(path: location.path, type: "file", size: data.count)
        case .repositoryItem(let id, let path):
            try await fileRepository.writeRepositoryFile(id, path: path, data: data)
            return fileSystemItem(path: location.path, type: "file", size: data.count)
        case .deviceItem:
            try await writeDeviceFile(location, data: data, expected: expected)
            return fileSystemItem(path: location.path, type: "file", size: data.count)
        case .root, .artifacts, .skills, .skill, .skillDirectory, .repositories, .repository, .conversations, .conversation, .conversationMetadata, .conversationTurns, .files, .deviceFolder:
            throw VirtualFileSystem.Error.notFile(location.path)
        }
    }

    private func writeDeviceFile(_ location: VirtualFileSystem.Location, data: Data, expected: String? = nil) async throws {
        try await withDeviceFile(location, mode: .write) { url in
            try FileManager.default.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
            if let expected {
                let file = try FileHandle(forReadingFrom: url)
                defer { try? file.close() }
                let current = try file.read(upToCount: FileLimits.textBytes + 1) ?? Data()
                guard String(data: current, encoding: .utf8) == expected else {
                    throw OxFunctionError(code: "file_changed", message: "File changed after reading: \(location.path)", recovery: "Read the file again with the read tool, then rebuild the edit from the current content.")
                }
            }
            try Task.checkCancellation()
            try data.write(to: url, options: .atomic)
        }
    }

    nonisolated private func fileSystemItem(
        path: String,
        type: String,
        size: Int?,
        modified: Date? = nil,
        cloud: String? = nil
    ) -> JSONValue {
        .object([
            "path": .string(path),
            "name": .string(path.split(separator: "/").last.map(String.init) ?? path),
            "type": .string(type),
            "size": size.map(JSONValue.int) ?? .null,
            "mtimeMs": .int(modified.map { Int($0.timeIntervalSince1970 * 1000) } ?? 0),
            "cloud": cloud.map(JSONValue.string) ?? .null,
        ])
    }

    nonisolated private static func cloudStatus(_ values: URLResourceValues) -> String? {
        guard values.isUbiquitousItem == true else { return nil }
        if values.ubiquitousItemDownloadingError != nil || values.ubiquitousItemUploadingError != nil { return "error" }
        if values.ubiquitousItemHasUnresolvedConflicts == true { return "conflict" }
        if values.ubiquitousItemIsDownloading == true { return "downloading" }
        if values.ubiquitousItemIsUploading == true { return "uploading" }
        switch values.ubiquitousItemDownloadingStatus {
        case .current: return "current"
        case .downloaded: return "outdated"
        default: return "cloudOnly"
        }
    }

    private func fileSystemReadJSON(path: String, result: FileLibrary.Read) -> JSONValue {
        .object([
            "path": .string(path),
            "text": result.text.map(JSONValue.string) ?? .null,
            "truncated": .bool(result.truncated),
            "unsupported": result.unsupported.map(JSONValue.string) ?? .null,
        ])
    }

    func refreshUserSkills() {
        guard StorageRoot.currentScope?.profileID == scope.profileID else { return }
        Skills.shared.refresh()
    }

    func requireProfileMutation(_ action: String) throws {
        guard retention == .persisted else {
            Log.session.info("Conversation.temporary blocked action=\(action)")
            throw OxFunctionError(code: "profile_required", message: "\(action): Temporary conversations can't save changes.", recovery: "Ask the user to continue in a Profile stored on this device to keep this result.")
        }
    }
}

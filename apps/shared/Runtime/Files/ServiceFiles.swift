import Foundation

extension Conversation {
    private static let serviceListPages = 20
    private static let serviceListEntries = 5_000

    nonisolated private enum ServiceNode: Sendable {
        case directory
        case resource(RemoteMCPResourceEntry)
        case dynamicSkillFile(uri: String)
    }

    var hasServiceFiles: Bool { attachedServices.contains { $0.isMCPService } }

    private func serviceFiles(_ service: Service) async throws -> RemoteMCPFileCapabilities? {
        guard let mcp = service.remoteMCPService else { return nil }
        if let files = mcp.descriptor?.files { return files }
        return try await mcp.resolve().files
    }

    func serviceFileBackend(operation: String, path: String, arguments: JSONValue, requestedPath: String) async throws -> JSONValue {
        let parts = path.split(separator: "/", omittingEmptySubsequences: false).map(String.init)
        guard parts.first == "services", parts.allSatisfy({ !$0.isEmpty && $0 != "." && $0 != ".." }) else {
            return Self.serviceFileError("not_found", "Service file not found")
        }
        let value: JSONValue
        do {
            if parts.count == 1 {
                value = try await serviceRootValue(operation: operation)
            } else {
                guard let service = attachedServices.first(where: { $0.domain == parts[1] }),
                      let mcp = service.remoteMCPService, let files = try await serviceFiles(service), !files.isEmpty else {
                    return Self.serviceFileError("not_found", "Attach an MCP service that exposes resources or skills to browse services/\(parts[1])/")
                }
                value = try await mcp.withFileClient(service) { client in
                    let tree = try await Self.serviceTree(client: client, files: files, domain: service.domain, path: Array(parts.dropFirst(2)))
                    return try await Self.serviceValue(operation: operation, path: path, tree: tree, client: client, includeImage: arguments.objectValue?["includeImage"]?.boolValue == true)
                }
            }
        } catch let error as ServiceFileFailure {
            return Self.serviceFileError(error.code, error.message)
        } catch {
            Log.service.error("ServiceFiles.\(operation) failed path=\(LogPrivacy.text(path)) error=\(LogPrivacy.text(error.localizedDescription))")
            throw error
        }
        try Task.checkCancellation()
        Log.service.info("ServiceFiles.\(operation) path=\(LogPrivacy.text(path)) requested=\(requestedPath == path)")
        return .object(["value": value])
    }

    func serviceFileMedia(path: String) async throws -> FileSystemMedia {
        let parts = path.split(separator: "/").map(String.init)
        guard parts.count > 2, parts[0] == "services",
              let service = attachedServices.first(where: { $0.domain == parts[1] }),
              let mcp = service.remoteMCPService, let files = try await serviceFiles(service) else {
            throw RuntimeError.bridge("Service file not found: \(path)")
        }
        let (data, mimeType) = try await mcp.withFileClient(service) { client in
            let tree = try await Self.serviceTree(client: client, files: files, domain: service.domain, path: Array(parts.dropFirst(2)))
            return try await Self.serviceData(path: path, tree: tree, client: client)
        }
        guard data.count <= 10 * 1024 * 1024 else { throw FileError.fileTooLarge(bytes: data.count, limit: 10 * 1024 * 1024) }
        let name = parts.last == RemoteMCPResourcePath.value ? parts[parts.count - 2] : parts[parts.count - 1]
        let file = FileItem(fileName: name, directory: URL(fileURLWithPath: NSTemporaryDirectory()))
        return FileSystemMedia(filename: name, mimeType: mimeType ?? file.mimeType, kind: Self.serviceKind(mimeType: mimeType, file: file), data: data, reference: nil)
    }

    private func serviceRootValue(operation: String) async throws -> JSONValue {
        switch operation {
        case "info": return Self.serviceInfo("services", directory: true)
        case "list":
            var domains: [String] = []
            for service in attachedServices where service.isMCPService {
                if let files = try await serviceFiles(service), !files.isEmpty { domains.append(service.domain) }
            }
            return .array(domains.sorted().map { Self.serviceInfo("services/\($0)", directory: true) })
        case "read": throw ServiceFileFailure(code: "is_directory", message: "Cannot read a directory")
        default: throw ServiceFileFailure(code: "permission_denied", message: "Service files are read-only")
        }
    }

    nonisolated private struct ServiceFileFailure: Error {
        let code: String
        let message: String
    }

    nonisolated private struct ServiceTree: Sendable {
        var nodes: [String: ServiceNode] = [:]
        var children: [String: Set<String>] = [:]
        var truncated = false

        mutating func insert(_ components: [String], node: ServiceNode) {
            guard !components.isEmpty else { return }
            for index in 0..<components.count - 1 {
                let parent = components[..<index].joined(separator: "/")
                children[parent, default: []].insert(components[index])
                let path = components[...index].joined(separator: "/")
                if case .resource(let entry) = nodes[path] {
                    nodes[path] = .directory
                    insert(Array(components[...index]) + [RemoteMCPResourcePath.value], node: .resource(entry))
                } else if nodes[path] == nil {
                    nodes[path] = .directory
                }
            }
            let path = components.joined(separator: "/")
            let parent = components.dropLast().joined(separator: "/")
            if case .directory = nodes[path] {
                insert(components + [RemoteMCPResourcePath.value], node: node)
                return
            }
            children[parent, default: []].insert(components[components.count - 1])
            nodes[path] = node
        }
    }

    private static func serviceTree(client: RemoteMCPClient, files: RemoteMCPFileCapabilities, domain: String, path: [String]) async throws -> ServiceTree {
        var tree = ServiceTree()
        let section = path.first
        if files.resources, section == nil || section == "resources" {
            tree.children["", default: []].insert("resources")
            tree.nodes["resources"] = .directory
            if section == "resources" {
                var cursor: String?
                var count = 0
                for _ in 0..<serviceListPages {
                    let page = try await client.page(method: "resources/list", key: "resources", cursor: cursor)
                    for item in page.items {
                        guard let fields = item.objectValue, let uri = fields["uri"]?.stringValue, !uri.isEmpty else { throw RemoteMCPError.invalidResponse }
                        let entry = RemoteMCPResourceEntry(uri: uri, mimeType: fields["mimeType"]?.stringValue, size: fields["size"]?.intValue, digest: nil)
                        tree.insert(["resources"] + RemoteMCPResourcePath.components(uri), node: .resource(entry))
                        count += 1
                    }
                    cursor = page.nextCursor
                    if cursor == nil || count >= serviceListEntries { break }
                }
                tree.truncated = cursor != nil
            }
        }
        if files.skills, section == nil || section == "skills" {
            tree.children["", default: []].insert("skills")
            tree.nodes["skills"] = .directory
            if section == "skills" {
                var cursor: String?
                var count = 0
                for _ in 0..<serviceListPages {
                    let page = try await client.page(method: "skills/list", key: "skills", cursor: cursor)
                    for item in page.items {
                        try await insertSkill(item, into: &tree, client: client, files: files, wanted: path.count > 1 ? path[1] : nil)
                        count += 1
                    }
                    cursor = page.nextCursor
                    if cursor == nil || count >= serviceListEntries { break }
                }
                tree.truncated = tree.truncated || cursor != nil
            }
        }
        if tree.truncated { Log.service.info("ServiceFiles.list truncated domain=\(domain)") }
        return tree
    }

    private static func insertSkill(_ item: JSONValue, into tree: inout ServiceTree, client: RemoteMCPClient, files: RemoteMCPFileCapabilities, wanted: String?) async throws {
        guard let fields = item.objectValue, let uri = fields["uri"]?.stringValue, uri.hasSuffix("/SKILL.md"),
              let name = RemoteMCPResourcePath.skillName(fields["frontmatter"]?.objectValue?["name"]?.stringValue) else {
            Log.service.info("ServiceFiles.skill skipped reason=invalid")
            return
        }
        let base = String(uri.dropLast("SKILL.md".count))
        tree.insert(["skills", name], node: .directory)
        guard wanted == nil || wanted == name else { return }
        if let manifest = fields["resources"]?.arrayValue {
            for resource in manifest {
                guard let file = resource.objectValue, let fileURI = file["uri"]?.stringValue, fileURI.hasPrefix(base) else { continue }
                let relative = fileURI.dropFirst(base.count).split(separator: "/").map { RemoteMCPResourcePath.encode(String($0)) }
                guard !relative.isEmpty else { continue }
                let entry = RemoteMCPResourceEntry(uri: fileURI, mimeType: file["mimeType"]?.stringValue,
                    size: file["size"]?.intValue, digest: file["digest"]?.stringValue)
                tree.insert(["skills", name] + relative, node: .resource(entry))
            }
        } else if fields["resources"]?.stringValue == "dynamic" {
            tree.insert(["skills", name, "SKILL.md"], node: .dynamicSkillFile(uri: uri))
            guard files.skillDirectories, wanted == name else { return }
            try await insertDynamicDirectory(String(base.dropLast()), base: base, prefix: ["skills", name], into: &tree, client: client, depth: 0)
        } else {
            throw RemoteMCPError.protocolError("skill \(name) has no resource manifest")
        }
    }

    private static func insertDynamicDirectory(_ uri: String, base: String, prefix: [String], into tree: inout ServiceTree, client: RemoteMCPClient, depth: Int) async throws {
        guard depth < 8 else { tree.truncated = true; return }
        var cursor: String?
        for _ in 0..<serviceListPages {
            let page = try await client.page(method: "resources/directory/read", key: "resources", cursor: cursor, params: ["uri": .string(uri)])
            for item in page.items {
                guard let fields = item.objectValue, let child = fields["uri"]?.stringValue, child.hasPrefix(base) else { continue }
                let relative = child.dropFirst(base.count).split(separator: "/").map { RemoteMCPResourcePath.encode(String($0)) }
                guard !relative.isEmpty else { continue }
                if fields["mimeType"]?.stringValue == "inode/directory" {
                    tree.insert(prefix + relative, node: .directory)
                    try await insertDynamicDirectory(child, base: base, prefix: prefix, into: &tree, client: client, depth: depth + 1)
                } else if child != base + "SKILL.md" {
                    tree.insert(prefix + relative, node: .dynamicSkillFile(uri: child))
                }
            }
            cursor = page.nextCursor
            if cursor == nil { return }
        }
        tree.truncated = true
    }

    private static func serviceValue(operation: String, path: String, tree: ServiceTree, client: RemoteMCPClient, includeImage: Bool) async throws -> JSONValue {
        let prefix = path.split(separator: "/").prefix(2).joined(separator: "/")
        let relative = path.split(separator: "/").dropFirst(2).joined(separator: "/")
        guard let node = relative.isEmpty ? .directory : tree.nodes[relative] else {
            throw ServiceFileFailure(code: "not_found", message: tree.truncated ? "Service file not found in the bounded listing" : "Service file not found")
        }
        switch operation {
        case "info":
            if case .directory = node { return serviceInfo(path, directory: true) }
            return serviceInfo(path, directory: false, size: serviceSize(node))
        case "list":
            guard case .directory = node else { throw ServiceFileFailure(code: "not_directory", message: "Not a directory") }
            return .array((tree.children[relative] ?? []).sorted().map { child in
                let key = relative.isEmpty ? child : relative + "/" + child
                let childNode = tree.nodes[key] ?? .directory
                if case .directory = childNode { return serviceInfo(prefix + "/" + key, directory: true) }
                return serviceInfo(prefix + "/" + key, directory: false, size: serviceSize(childNode))
            })
        case "read":
            let (data, mimeType) = try await serviceData(path: path, tree: tree, client: client)
            if includeImage, mimeType?.lowercased().hasPrefix("image/") == true,
               let image = await Task.detached(priority: .userInitiated, operation: { try? ImagePreparer.prepare(data) }).value {
                return .object(["type": .string("image"), "data": .string(image.data.base64EncodedString()),
                    "mimeType": .string(image.mimeType), "note": .string("Image read from \(path).")])
            }
            guard let text = String(data: data, encoding: .utf8) else {
                return .object(["path": .string(path), "text": .null, "truncated": .bool(false),
                    "unsupported": .string("Binary MCP resource (\(mimeType ?? "unknown type"), \(data.count) bytes); attach it with ox.fs.attach.")])
            }
            return .object(["path": .string(path), "text": .string(text), "truncated": .bool(false), "unsupported": .null])
        default:
            throw ServiceFileFailure(code: "permission_denied", message: "Service files are read-only")
        }
    }

    private static func serviceData(path: String, tree: ServiceTree, client: RemoteMCPClient) async throws -> (Data, String?) {
        let relative = path.split(separator: "/").dropFirst(2).joined(separator: "/")
        switch tree.nodes[relative] {
        case .resource(let entry):
            let data = try RemoteMCPResourceContent.data(try await client.readResource(uri: entry.uri), uri: entry.uri)
            try RemoteMCPResourceContent.verify(data, against: entry)
            return (data, entry.mimeType)
        case .dynamicSkillFile(let uri):
            let contents = try await client.readResource(uri: uri)
            return (try RemoteMCPResourceContent.data(contents, uri: uri), contents.first?.objectValue?["mimeType"]?.stringValue)
        case .directory:
            throw ServiceFileFailure(code: "is_directory", message: "Cannot read a directory")
        case nil:
            throw ServiceFileFailure(code: "not_found", message: "Service file not found")
        }
    }

    private static func serviceSize(_ node: ServiceNode) -> JSONValue {
        if case .resource(let entry) = node, let size = entry.size { return .int(size) }
        return .null
    }

    private static func serviceInfo(_ path: String, directory: Bool, size: JSONValue = .null) -> JSONValue {
        .object(["path": .string(path), "name": .string(path.split(separator: "/").last.map(String.init) ?? path),
                 "kind": .string(directory ? "directory" : "file"), "size": directory ? .int(0) : size, "mtimeMs": .int(0)])
    }

    private static func serviceFileError(_ code: String, _ message: String) -> JSONValue {
        .object(["error": .object(["code": .string(code), "message": .string(message)])])
    }

    private static func serviceKind(mimeType: String?, file: FileItem) -> FileItem.Kind {
        guard let mimeType = mimeType?.lowercased() else { return file.kind }
        if mimeType.hasPrefix("image/") && mimeType != "image/svg+xml" { return .image }
        if mimeType == "application/pdf" { return .pdf }
        if mimeType == "text/html" { return .html }
        if mimeType.hasPrefix("text/") || mimeType.hasSuffix("json") || mimeType.hasSuffix("xml") { return .text }
        return file.kind
    }
}

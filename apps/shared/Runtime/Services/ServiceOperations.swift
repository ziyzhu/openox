import Foundation
import WebKit

@MainActor
final class ServiceOperations {
    private static let maximumFindResults = 10

    let serviceManager: ServiceManager
    let conversationOwner: WebConversation.Owner
    let resolveConversationAttachments: ([JSONValue]) async throws -> [WebsiteAttachment]
    let resolveService: (String) async throws -> Service
    let resolveAction: (String) async throws -> (Service, String)
    let setServiceAttached: ((String, Bool) -> Void)?
    let attachedDomains: () -> Set<String>
    let requireApproval: (String, ActionPolicy?, Any?, String?, String?) async throws -> Void
    let presentControl: (ServiceControl, Service) async -> JSONValue?
    let readMCPFile: (String, String) async throws -> Data
    let receiveFiles: @MainActor ([RemoteMCPFile]) async throws -> Void
    let serviceChanged: (String) -> Void
    let begin: (String, JSONValue, String) -> UUID
    let finish: (UUID, Result<JSONValue?, Error>) -> Void
    let native: NativeServiceOperations
    let presentServiceHandoff: ((Service, BrowserSession, ServiceHandoffSession) async -> ServiceHandoffSession.Outcome)?
    let rememberSecret: ((UserInputRequest) async -> Bool)?

    init(
        serviceManager: ServiceManager,
        conversationOwner: WebConversation.Owner,
        resolveConversationAttachments: @escaping ([JSONValue]) async throws -> [WebsiteAttachment] = { refs in
            guard refs.isEmpty else { throw WebsiteProviderError("This caller cannot stage website attachments", kind: .unsupportedInput) }
            return []
        },
        resolveService: @escaping (String) async throws -> Service,
        resolveAction: @escaping (String) async throws -> (Service, String),
        setServiceAttached: ((String, Bool) -> Void)? = nil,
        attachedDomains: @escaping () -> Set<String> = { [] },
        approve: @escaping (String, ActionPolicy?, Any?, String?, String?) async throws -> Void,
        presentControl: @escaping (ServiceControl, Service) async -> JSONValue?,
        readMCPFile: @escaping (String, String) async throws -> Data = { _, _ in throw RuntimeError.bridge("This caller cannot transfer local MCP files") },
        receiveFiles: @escaping @MainActor ([RemoteMCPFile]) async throws -> Void,
        serviceChanged: @escaping (String) -> Void,
        begin: @escaping (String, JSONValue, String) -> UUID,
        finish: @escaping (UUID, Result<JSONValue?, Error>) -> Void,
        native: NativeServiceOperations,
        presentServiceHandoff: ((Service, BrowserSession, ServiceHandoffSession) async -> ServiceHandoffSession.Outcome)? = nil,
        rememberSecret: ((UserInputRequest) async -> Bool)? = nil
    ) {
        self.serviceManager = serviceManager
        self.conversationOwner = conversationOwner
        self.resolveConversationAttachments = resolveConversationAttachments
        self.resolveService = resolveService
        self.resolveAction = resolveAction
        self.setServiceAttached = setServiceAttached
        self.attachedDomains = attachedDomains
        self.requireApproval = approve
        self.presentControl = presentControl
        self.readMCPFile = readMCPFile
        self.receiveFiles = receiveFiles
        self.serviceChanged = serviceChanged
        self.begin = begin
        self.finish = finish
        self.native = native
        self.presentServiceHandoff = presentServiceHandoff
        self.rememberSecret = rememberSecret
    }

    static func encodeToJSON<T: Encodable>(_ value: T) throws -> JSONValue {
        let data = try JSONEncoder().encode(value)
        return .from(try JSONSerialization.jsonObject(with: data, options: [.fragmentsAllowed]))
    }

    private func tracked(_ action: String, _ args: JSONValue, purpose: String, _ body: () async throws -> JSONValue?) async throws -> JSONValue? {
        try await recorded(action, args, purpose: purpose) {
            try await requireApproval(
                action: action,
                args: args.toAny(),
                purpose: purpose
            )
            return try await body()
        }
    }

    func recorded(_ name: String, _ args: JSONValue, purpose: String, _ body: () async throws -> JSONValue?) async throws -> JSONValue? {
        try Task.checkCancellation()
        let id = begin(name, args, purpose)
        do {
            let value = try await body()
            finish(id, .success(value))
            return value
        } catch {
            finish(id, .failure(error))
            throw error
        }
    }

    func requireApproval(
        action: String,
        defaultPolicy: ActionPolicy? = nil,
        args: Any? = nil,
        purpose: String? = nil,
        prompt: String? = nil
    ) async throws {
        try await requireApproval(action, defaultPolicy, args, purpose, prompt)
    }

    func validateService(domain: String, purpose: String) async throws -> JSONValue? {
        let domain = domain.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        return try await tracked(Actions.serviceValidate, .object(["domain": .string(domain)]), purpose: purpose) {
            try await self.serviceManager.validateService(domain: domain)
            return .object(["domain": .string(domain), "valid": .bool(true)])
        }
    }

    func createService(kind: String, domain: String, name: String, endpoint: String?, transport: String?, faviconURL: JSONValue?, purpose: String) async throws -> JSONValue? {
        let name = name.trimmingCharacters(in: .whitespacesAndNewlines)
        guard kind == "mcp", domain.isEmpty, !name.isEmpty, let endpoint else {
            throw RuntimeError.bridge("ox.service.create: MCP requires a nonempty name, endpoint, and no domain. Create web/API source with ox.fs under repositories/local/.")
        }
        return try await saveMCP(endpoint: endpoint, transport: transport, faviconURL: faviconURL, replacing: nil, name: name, purpose: purpose)
    }

    func updateService(domain: String, fields: [String: JSONValue], purpose: String) async throws -> JSONValue? {
        let identifier = domain.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let matches = serviceManager.services.filter { service in
            guard let endpoint = service.definition.mcpEndpoint else { return false }
            return service.title.lowercased() == identifier || endpoint.host?.lowercased() == identifier
        }
        let exact = serviceManager.service(domain: identifier)
        guard exact != nil || matches.count <= 1 else {
            throw RuntimeError.bridge("ox.service.update: multiple MCP services match '\(identifier)'; use the assigned domain from the saved repositories/local/mcp/<domain>/service.json definition.")
        }
        guard let service = exact ?? matches.first else {
            throw RuntimeError.bridge("ox.service.update: service '\(identifier)' does not exist; use ox.service.create for a new service.")
        }
        let name: String?
        if let value = fields["name"] {
            guard let text = value.stringValue?.trimmingCharacters(in: .whitespacesAndNewlines), !text.isEmpty else {
                throw RuntimeError.bridge("ox.service.update: name must be a nonempty string.")
            }
            name = text
        } else {
            name = nil
        }
        var fields = fields
        fields.removeValue(forKey: "name")
        if fields.isEmpty, let name {
            let args: JSONValue = .object(["domain": .string(service.domain), "name": .string(name)])
            return try await tracked(Actions.serviceUpdate, args, purpose: purpose) {
                self.serviceManager.renameService(service, to: name)
                return try self.serviceSnapshot(service)
            }
        }
        let kind = Self.serviceKind(service)
        let allowed: Set<String>
        switch kind {
        case "web", "api": allowed = []
        case "mcp": allowed = ["endpoint", "transport", "faviconUrl"]
        default: throw RuntimeError.bridge("ox.service.update: native services support only name.")
        }
        let unsupported = Set(fields.keys).subtracting(allowed).sorted()
        guard unsupported.isEmpty else {
            throw RuntimeError.bridge("ox.service.update: unsupported fields for \(kind): \(unsupported.joined(separator: ", ")); supported fields: \(allowed.union(["name"]).sorted().joined(separator: ", ")).")
        }
        if let currentEndpoint = service.definition.mcpEndpoint {
            guard service.isLocalService else {
                throw RuntimeError.bridge("ox.service.update: repository MCP definitions are read-only; copy the service to Local before editing it.")
            }
            return try await saveMCP(
                endpoint: fields["endpoint"]?.stringValue ?? currentEndpoint.absoluteString,
                transport: fields["transport"]?.stringValue ?? service.definition.mcpTransport?.rawValue,
                faviconURL: fields["faviconUrl"],
                replacing: service,
                name: name,
                purpose: purpose
            )
        }
        throw RuntimeError.bridge("ox.service.update: provide a name, or edit Local source with ox.fs under repositories/local/.")
    }

    private func saveMCP(endpoint: String, transport: String?, faviconURL: JSONValue?, replacing: Service?, name: String? = nil, purpose: String) async throws -> JSONValue? {
        guard let connectionName = name ?? replacing?.definition.name else {
            throw RuntimeError.bridge("MCP requires a name.")
        }
        let endpoint = try RemoteMCPService.endpoint(endpoint)
        guard transport == nil || transport == "auto" || RemoteMCPTransport(rawValue: transport!) != nil else {
            throw RuntimeError.bridge("MCP transport must be 'auto', 'streamable-http', or 'sse'.")
        }
        let resolvedFaviconURL: URL?
        if let faviconURL {
            guard faviconURL == .null || faviconURL.stringValue != nil else {
                throw RuntimeError.bridge("MCP faviconUrl must be an HTTPS URL or null.")
            }
            resolvedFaviconURL = try ServiceDefinition.faviconURL(faviconURL.stringValue)
        } else {
            resolvedFaviconURL = replacing?.definition.faviconURL
        }
        let resolvedTransport = transport.flatMap(RemoteMCPTransport.init(rawValue:))
        let action = replacing == nil ? Actions.serviceCreate : Actions.serviceUpdate
        var fields: [String: JSONValue] = [
            "kind": .string("mcp"),
            "endpoint": .string(endpoint.absoluteString),
            "transport": .string(transport ?? "auto"),
        ]
        if let name { fields["name"] = .string(name) }
        if let faviconURL { fields["faviconUrl"] = faviconURL }
        if let replacing { fields["domain"] = .string(replacing.domain) }
        let args: JSONValue = .object(fields)
        return try await tracked(action, args, purpose: purpose) {
            let service = try await self.serviceManager.connectRemoteMCP(
                endpoint.absoluteString,
                name: connectionName,
                transport: resolvedTransport,
                faviconURL: resolvedFaviconURL,
                replacing: replacing
            )
            if let name { self.serviceManager.renameService(service, to: name) }
            if let replacing { serviceChanged(replacing.domain) }
            return try serviceSnapshot(service)
        }
    }

    func deleteService(domain: String, purpose: String) async throws -> JSONValue? {
        let cleanDomain = domain.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let currentService = serviceManager.service(domain: cleanDomain)
        var fields: [String: JSONValue] = ["domain": .string(cleanDomain)]
        if let endpoint = currentService?.definition.mcpEndpoint {
            fields["endpoint"] = .string(endpoint.absoluteString)
        }
        let args: JSONValue = .object(fields)
        return try await tracked(Actions.serviceDelete, args, purpose: purpose) {
            if let currentService, currentService.isMCPService {
                try await self.serviceManager.removeRemoteMCP(currentService)
                serviceChanged(cleanDomain)
                return .object(["domain": .string(cleanDomain), "kind": .string("mcp"), "deleted": .bool(true)])
            }
            let kind = try await self.serviceManager.deleteLocalService(
                domain: cleanDomain,
                locale: AppLocale.shared.serviceLocale(for: AppRegion.shared.region)
            )
            let replacement = self.serviceManager.service(domain: cleanDomain)
            serviceChanged(cleanDomain)
            var result: [String: JSONValue] = [
                "domain": .string(cleanDomain),
                "kind": .string(kind.rawValue),
                "deleted": .bool(true),
                "source": .string("local"),
            ]
            if let replacement,
               case .repository(let repository, let provenance) = replacement.definition.source {
                result["replacementRepository"] = .string(repository)
                result["replacementProvenance"] = .string(provenance.rawValue)
            }
            return .object(result)
        }
    }

    func repositoryConflicts(service: String?, compare: Bool, purpose: String) async throws -> JSONValue? {
        guard !compare || service != nil else {
            throw RuntimeError.bridge("Source comparison requires an exact service from ox.repository.conflicts.")
        }
        let service = service.map(Self.conflictServiceID)
        var fields = service.map { ["service": JSONValue.string($0)] } ?? [:]
        fields["compare"] = .bool(compare)
        return try await tracked(Actions.repositoryConflicts, .object(fields), purpose: purpose) {
            let conflicts = try await self.serviceManager.currentRepositoryConflicts().filter { service == nil || $0.serviceID == service }
            var result: [String: JSONValue] = [
                "conflicts": .array(conflicts.prefix(100).map { conflict in
                    .object([
                        "service": .string(conflict.serviceID),
                        "selectedRepository": conflict.selectedRepositoryID.map(JSONValue.string) ?? .null,
                        "candidates": .array(conflict.candidates.map { candidate in
                            .object(["repository": .string(candidate.repositoryID), "name": .string(candidate.repositoryName),
                                "path": .string(candidate.path)])
                        }),
                    ])
                }),
                "truncated": .bool(conflicts.count > 100),
            ]
            if compare, let service {
                result["comparison"] = try await self.serviceManager.compareServiceSources(service)
            }
            return .object(result)
        }
    }

    private static func conflictServiceID(_ service: String) -> String {
        (try? Repository.ServiceID(service))?.runtimeID ?? service
    }

    func resolveRepositoryConflict(service: String, repository: String, purpose: String) async throws -> JSONValue? {
        let service = Self.conflictServiceID(service)
        let args: JSONValue = .object(["service": .string(service), "repository": .string(repository)])
        return try await tracked(Actions.repositoryResolve, args, purpose: purpose) {
            let changed = try await self.serviceManager.resolveConflict(
                serviceID: service,
                repositoryID: repository,
                locale: AppLocale.shared.serviceLocale(for: AppRegion.shared.region)
            )
            return .object([
                "service": .string(service),
                "selectedRepository": .string(repository),
                "reloadRequired": .bool(changed && self.attachedDomains().contains(service)),
            ])
        }
    }

    func connectRepository(origin: String, commit: String?, token tokenKey: String?, purpose: String) async throws -> JSONValue? {
        let origin = origin.trimmingCharacters(in: .whitespacesAndNewlines)
        let commit = commit?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let mounted = origin.hasPrefix("mounts/") || origin.hasPrefix("files/")
        if let commit {
            guard !mounted, Repository.isCommitHash(commit) else {
                throw RuntimeError.bridge("ox.repository.connect: commit must be a full 40-character hash and applies only to Git URLs")
            }
        }
        if !mounted {
            guard let url = URL(string: origin), url.scheme == "https", url.host != nil,
                  url.user == nil, url.password == nil, url.fragment == nil else {
                throw RuntimeError.bridge("ox.repository.connect: use an HTTPS Git URL without credentials or a fragment, or mounts/<grant-id>[/subfolder]")
            }
        }
        let token = try tokenKey.map { try repositoryToken($0, origin: origin, mounted: mounted) }
        return try await tracked(
            Actions.repositoryConnect,
            .object(["origin": .string(origin), "commit": commit.map(JSONValue.string) ?? .null, "token": .bool(token != nil)]),
            purpose: purpose
        ) {
            let locale = AppLocale.shared.serviceLocale(for: AppRegion.shared.region)
            let repository: Repository.Descriptor
            if mounted {
                repository = try await self.serviceManager.connectMountedRepository(path: origin, locale: locale)
            } else {
                guard let url = URL(string: origin) else { throw RuntimeError.bridge("Invalid repository origin") }
                repository = try await self.serviceManager.connectRepository(from: url, commit: commit, token: token, locale: locale)
            }
            return .object([
                "id": .string(repository.id),
                "name": .string(repository.name),
                "origin": .string(origin),
                "commit": commit.map(JSONValue.string) ?? .null,
                "serviceCount": .int(repository.serviceCount),
                "skillCount": .int(repository.skills.count),
                "connected": .bool(true),
            ])
        }
    }

    private func repositoryToken(_ key: String, origin: String, mounted: Bool) throws -> String {
        guard !mounted, let host = URL(string: origin)?.host(), key.hasPrefix(SecretInputs.prefix),
              let input = SecretInputs.entry(key), input.scope == native.id, input.serviceID == "git:\(host)" else {
            throw RuntimeError.bridge("ox.repository.connect: token must be the reference that ox.user.input returned in this conversation for a sensitive field with serviceID git:<origin host>")
        }
        return input.value
    }

    func disconnectRepository(repository: String, purpose: String) async throws -> JSONValue? {
        guard let selected = serviceManager.repositories.first(where: {
            $0.id == repository && [.remote, .mounted].contains($0.provenance)
        }) else {
            throw RuntimeError.bridge("ox.repository.disconnect: select a remote or mounted repository ID from ox.repository.list")
        }
        let args: JSONValue = .object([
            "id": .string(selected.id),
            "name": .string(selected.name),
            "origin": selected.origin.map { .string($0.absoluteString) } ?? .null,
            "serviceCount": .int(selected.serviceCount),
        ])
        return try await tracked(Actions.repositoryDisconnect, args, purpose: purpose) {
            try await self.serviceManager.disconnectRepository(
                selected.id,
                locale: AppLocale.shared.serviceLocale(for: AppRegion.shared.region)
            )
            return .object(["id": .string(selected.id), "disconnected": .bool(true)])
        }
    }

    func enableRepository(repository: String, enabled: Bool, purpose: String) async throws -> JSONValue? {
        guard let selected = serviceManager.repositories.first(where: { $0.id == repository }) else {
            throw RuntimeError.bridge("ox.repository.enable: select an existing repository ID from ox.repository.list")
        }
        let args: JSONValue = .object([
            "repository": .string(selected.id),
            "name": .string(selected.name),
            "enabled": .bool(enabled),
        ])
        return try await tracked(Actions.repositoryEnable, args, purpose: purpose) {
            try Task.checkCancellation()
            let previous = self.serviceManager.repositories.first(where: { $0.id == repository })?.isEnabled
            let updated = try await self.serviceManager.setRepositoryEnabled(
                repository,
                enabled: enabled,
                locale: AppLocale.shared.serviceLocale(for: AppRegion.shared.region)
            )
            return .object([
                "id": .string(updated.id),
                "enabled": .bool(updated.isEnabled),
                "changed": .bool(previous != updated.isEnabled),
                "serviceCount": .int(updated.serviceCount),
                "skillCount": .int(updated.skills.count),
            ])
        }
    }

    func enableService(_ service: String, repository: String, enabled: Bool, purpose: String) async throws -> JSONValue? {
        guard let selected = serviceManager.repositories.first(where: { $0.id == repository }),
              selected.services.contains(where: { $0.runtimeID == service }) else {
            throw RuntimeError.bridge("ox.repository.enable: select an existing repository ID and one of its services from ox.repository.list")
        }
        let args: JSONValue = .object([
            "repository": .string(selected.id),
            "name": .string(selected.name),
            "service": .string(service),
            "enabled": .bool(enabled),
        ])
        return try await tracked(Actions.repositoryEnable, args, purpose: purpose) {
            try Task.checkCancellation()
            let previous = self.serviceManager.repositories.first(where: { $0.id == repository })?
                .services.first(where: { $0.runtimeID == service })?.isEnabled
            let updated = try await self.serviceManager.setServiceEnabled(
                service,
                in: repository,
                enabled: enabled,
                locale: AppLocale.shared.serviceLocale(for: AppRegion.shared.region)
            )
            let repositoryState = self.serviceManager.repositories.first(where: { $0.id == repository })
            return .object([
                "id": .string(repository),
                "service": .string(updated.runtimeID),
                "enabled": .bool(updated.isEnabled),
                "changed": .bool(previous != updated.isEnabled),
                "serviceCount": .int(repositoryState?.services.count(where: \.isEnabled) ?? 0),
                "skillCount": .int(repositoryState?.skills.count ?? 0),
            ])
        }
    }

    func syncRepository(repository: String, purpose: String) async throws -> JSONValue? {
        guard let selected = serviceManager.repositories.first(where: {
            $0.id == repository && [.remote, .mounted].contains($0.provenance)
        }) else {
            throw RuntimeError.bridge("ox.repository.sync: select a remote or mounted repository ID from ox.repository.list")
        }
        let args: JSONValue = .object([
            "id": .string(selected.id),
            "name": .string(selected.name),
            "serviceCount": .int(selected.serviceCount),
        ])
        return try await tracked(Actions.repositorySync, args, purpose: purpose) {
            let synced = try await self.serviceManager.syncRepository(
                selected.id,
                locale: AppLocale.shared.serviceLocale(for: AppRegion.shared.region)
            )
            return .object([
                "id": .string(synced.id),
                "name": .string(synced.name),
                "serviceCount": .int(synced.serviceCount),
                "skillCount": .int(synced.skills.count),
                "synced": .bool(true),
            ])
        }
    }

    func inspectService(domain: String, cursor: String?, purpose: String) async throws -> JSONValue? {
        let cleanDomain = domain.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !cleanDomain.isEmpty, cleanDomain.count <= 500 else {
            throw RuntimeError.bridge("ox.service.inspect: domain must contain 1-500 characters")
        }
        let service = try await resolveService(cleanDomain)
        var fields: [String: JSONValue] = ["domain": .string(cleanDomain)]
        if let cursor { fields["cursor"] = .string(cursor) }
        return try await tracked(Actions.serviceInspect, .object(fields), purpose: purpose) {
            guard await service.loadManifest(reason: .inspect) != nil else {
                let reason: String
                if case .unavailable(let error) = service.capabilityState { reason = error }
                else { reason = "Service capabilities could not be loaded." }
                throw OxFunctionError(code: "capabilities_unavailable", message: reason, recovery: "Invoke the service's standard setup action if authorization is required; otherwise inspect the source or connection error. Failure does not establish that the service has no actions.")
            }
            let definition = service.definition
            try definition.validateStandardServiceActions()
            let standard = definition.standardServiceActions
            let ids = Set(standard.map(\.id))
            let actions = definition.exposedActions.filter { !ids.contains($0.id) }.sorted { $0.id < $1.id }
            let start: Int
            if let cursor {
                guard let previous = actions.firstIndex(where: { definition.qualifiedActionName($0.id) == cursor }) else {
                    throw OxFunctionError(code: "invalid_argument", message: "Invalid or stale service inspection cursor.", recovery: "Inspect the same service without cursor to restart pagination.")
                }
                start = previous + 1
            } else { start = 0 }
            let page = actions.dropFirst(start).prefix(10)
            let details = try Dictionary(uniqueKeysWithValues: page.map { action in
                guard let detail = OxActions.detail(definition: definition, id: action.id) else {
                    throw RuntimeError.bridge("ox.service.inspect: missing action contract '\(action.id)'.")
                }
                return (action.id, detail)
            })
            try Secret.inferMissingTypes()
            let secrets = try Secret.associatedEntries(namespace: definition.actionNamespace)
                .sorted { $0.displayName.localizedStandardCompare($1.displayName) == .orderedAscending }
            var result: [String: JSONValue] = [
                "service": try self.serviceSnapshot(service),
                "standardActions": .array(standard.map { .string($0.id) }),
                "actions": .object(details),
                "secrets": .array(secrets.map { entry in
                    .object([
                        "key": .string(entry.key),
                        "displayName": .string(entry.displayName),
                        "type": .string(entry.type?.rawValue ?? ""),
                        "serviceID": entry.serviceID.map(JSONValue.string) ?? .null,
                    ])
                }),
            ]
            if let files = service.remoteMCPService?.descriptor?.files, !files.isEmpty {
                result["files"] = .object(["path": .string("services/\(service.domain)/"), "resources": .bool(files.resources), "skills": .bool(files.skills)])
            }
            if service.isWebService, let methods = definition.manifest.objectValue?["auth"]?.arrayValue {
                result["auth"] = .array(methods)
            }
            if start + page.count < actions.count, let last = page.last {
                result["nextCursor"] = .string(definition.qualifiedActionName(last.id))
            }
            Log.session.info("bridge.service.inspect domain=\(cleanDomain) count=\(details.count) continued=\(cursor != nil) more=\(result["nextCursor"] != nil)")
            return .object(result)
        }
    }

    func attachService(domain: String, purpose: String) async throws -> JSONValue? {
        try await tracked(Actions.serviceAttach, .object(["domain": .string(domain)]), purpose: purpose) {
            guard let setServiceAttached else { throw RuntimeError.bridge("This caller cannot attach services") }
            let service = try await resolveService(domain)
            try Task.checkCancellation()
            setServiceAttached(service.domain, true)
            Log.session.info("bridge.service.attach domain=\(service.domain)")
            return try serviceSnapshot(service)
        }
    }

    func detachService(domain: String, purpose: String) async throws -> JSONValue? {
        try await tracked(Actions.serviceDetach, .object(["domain": .string(domain)]), purpose: purpose) {
            guard let setServiceAttached else { throw RuntimeError.bridge("This caller cannot detach services") }
            setServiceAttached(domain, false)
            Log.session.info("bridge.service.detach domain=\(domain)")
            return .object(["domain": .string(domain), "detached": .bool(true)])
        }
    }

    func listAttachedServices(purpose: String) async throws -> JSONValue? {
        try await tracked(Actions.serviceListAttached, .object([:]), purpose: purpose) {
            let services = attachedDomains().sorted().compactMap { serviceManager.service(domain: $0) }
            Log.session.info("bridge.service.listAttached count=\(services.count)")
            return .array(try services.map { try serviceSnapshot($0) })
        }
    }

    func listServices(kind: String?, action: String?, purpose: String) async throws -> JSONValue? {
        if let kind, !["web", "api", "ios", "mcp"].contains(kind) {
            throw RuntimeError.bridge("ox.service.list: kind must be 'web', 'api', 'ios', or 'mcp'")
        }
        if let action, action != "search" {
            throw RuntimeError.bridge("ox.service.list: action must be 'search'")
        }
        var fields: [String: JSONValue] = [:]
        fields["kind"] = kind.map(JSONValue.string)
        fields["action"] = action.map(JSONValue.string)
        let args: JSONValue = .object(fields)
        return try await tracked(Actions.serviceList, args, purpose: purpose) {
            guard serviceManager.monoRepositoryState == .ready else {
                throw RuntimeError.bridge("ox.service.list: Ox Server is still loading services. Try again later.")
            }
            let services = Dictionary(uniqueKeysWithValues: serviceManager.services.map { ($0.domain, $0) })
            var entries = try services.values.filter { $0.isIOSService || $0.isMCPService }.map { service in
                var fields = try Self.serviceSnapshotFields(service, attached: attachedDomains().contains(service.domain))
                fields["manifestPath"] = .string(Self.manifestPath(service))
                return JSONValue.object(fields)
            }
            for entry in try await serviceManager.serviceSourceListings() {
                guard var fields = entry.objectValue, let domain = fields["domain"]?.stringValue else { continue }
                fields["login"] = .string("unknown")
                if let name = serviceManager.serviceNames[domain] { fields["name"] = .string(name) }
                fields["attached"] = .bool(attachedDomains().contains(domain))
                if fields["validationError"] == nil, let service = services[domain] {
                    fields.merge(try Self.serviceSnapshotFields(service, attached: attachedDomains().contains(domain))) { current, _ in current }
                }
                entries.append(.object(fields))
            }
            let snapshots = entries
                .filter { kind == nil || $0.objectValue?["kind"]?.stringValue == kind }
                .filter { entry in
                    guard let action else { return true }
                    guard let domain = entry.objectValue?["domain"]?.stringValue, let service = services[domain] else { return false }
                    return service.definition.standardServiceActions.contains { $0.id == action }
                }
                .sorted { ($0.objectValue?["domain"]?.stringValue ?? "") < ($1.objectValue?["domain"]?.stringValue ?? "") }
            Log.session.info("bridge.service.list kind=\(kind ?? "all") action=\(action ?? "any") count=\(snapshots.count) invalid=\(snapshots.filter { $0.objectValue?["validationError"] != nil }.count)")
            return .array(snapshots)
        }
    }

    func findServices(query: String, purpose: String) async throws -> JSONValue? {
        try await tracked(Actions.serviceFind, .object(["query": .string(query)]), purpose: purpose) {
            guard serviceManager.monoRepositoryState == .ready else {
                Log.session.info("bridge.service.find unavailable monoRepository=loading chars=\(query.count)")
                throw RuntimeError.bridge("ox.service.find: Ox Server is still loading services. Continue without service discovery or try again later.")
            }
            return try await serviceSuggestions(query: query)
        }
    }

    func serviceSuggestions(query: String) async throws -> JSONValue {
        guard serviceManager.monoRepositoryState == .ready else {
            Log.session.info("bridge.service.suggestions unavailable monoRepository=loading chars=\(query.count)")
            return .null
        }
        let matches = await serviceManager.search(query, filter: .all).prefix(Self.maximumFindResults)
        let attached = attachedDomains()
        let results = matches.map {
            ServiceFindResult(
                match: $0,
                attached: attached.contains($0.service.domain),
                kind: Self.serviceKind($0.service)
            )
        }
        Log.session.info("bridge.service.suggestions chars=\(query.count) hits=\(results.count)")
        return try Self.encodeToJSON(results)
    }

    func showBrowserPage(pageID: String, signIn domain: String?, purpose: String) async throws -> JSONValue {
        let signIn: Service? = if let domain { try await signInService(domain) } else { nil }
        let (result, login) = try await presentBrowserPage(pageID: pageID, signIn: signIn, purpose: purpose)
        guard let login, login.values["password"] != nil, result.objectValue?["status"]?.stringValue == "completed" else { return result }
        if let signIn {
            let page = try await native.livePage(pageID)
            try await settle(page)
            guard try await currentSessions(service: signIn, page: page, purpose: purpose)?.isEmpty == false else {
                Log.service.info("Service.login remember skipped domain=\(signIn.domain) reason=unverified")
                return result
            }
        }
        _ = await offerToRemember(login)
        return result
    }

    func presentBrowserPage(pageID: String, signIn: Service?, purpose: String) async throws -> (JSONValue, LoginCapture.Captured?) {
        let page = try await native.livePage(pageID)
        let service = signIn ?? page.lastInvocation.flatMap { serviceManager.service(domain: $0.domain) } ?? serviceManager.browserService
        guard page.secretAttempt?.holdsValues != true,
              let action = await service.inspectionAction() else { throw Service.EvalError.notReady }
        let browser = try await native.browserSession(arguments: ["pageId": .string(pageID)])
        let invocationID = page.lastInvocation?.id
        guard let lease = try await serviceManager.actionScheduler.reserveForPresentation(action, on: page, allowUnready: true) else {
            throw Service.EvalError.notReady
        }
        do {
            try await browser.prepareForUserInteraction()
            try await requirePresentablePage(service: service, page: page)
            guard lease.isActive, page.lastInvocation?.id == invocationID else {
                throw Service.EvalError.contextInvalidated
            }
        } catch {
            lease.release()
            throw error
        }
        let owner = serviceManager.services.first { $0.servicePages.contains { $0 === page } } ?? serviceManager.browserService
        let isLogin = signIn != nil
            || page.lastInvocation?.actionID == WebSessionContract.loginAction && WebSessionContract.isEnabled(service.definition)
        defer { lease.release() }
        let handoff = ServiceHandoffSession(
            service: owner,
            servicePage: page,
            title: service.title,
            navigationTitle: service.title,
            control: isLogin ? .login(domain: service.domain, serviceName: service.title) : nil
        )
        let capture = isLogin ? LoginCapture() : nil
        await capture?.install(on: page, owner: service, credentials: rememberSecret != nil)
        let outcome: ServiceHandoffSession.Outcome
        if Task.isCancelled || !lease.isActive || !page.isOpen {
            outcome = .failed
        } else if let presentServiceHandoff {
            outcome = await presentServiceHandoff(owner, page, handoff)
        } else {
            outcome = await native.presentations.serviceHandoff.present(session: handoff)
        }
        await capture?.remove()
        await browser.finishUserInteraction()
        var captured: LoginCapture.Captured?
        if let capture {
            Log.service.info("Service.login trace domain=\(service.domain) page=\(page.logLabel) steps=\(capture.steps.count) truncated=\(capture.truncated) outcome=\(outcome.rawValue)")
            if outcome == .completed, lease.isActive, !Task.isCancelled {
                for (index, step) in capture.steps.enumerated() {
                    Log.service.info("Service.login traceStep domain=\(service.domain) page=\(page.logLabel) index=\(index) step=\(step.jsonString())")
                }
                captured = capture.captured(service: service)
            }
        }
        await capture?.discard()
        try Task.checkCancellation()
        guard outcome != .failed, lease.isActive else {
            throw OxFunctionError(code: "page_unavailable", message: "The live page interaction could not be completed.", recovery: "Inspect the preserved page. Do not reopen automatically or repeat a mutation.")
        }
        Log.service.info("Browser.showPage interaction domain=\(service.domain) session=\(page.logLabel) outcome=\(outcome.rawValue)")
        return (.object(["status": .string(outcome.rawValue)]), captured)
    }

    func requirePresentablePage(service: Service, page: BrowserSession) async throws {
        let deadline = ContinuousClock.now.advanced(by: .seconds(15))
        while true {
            try Task.checkCancellation()
            guard service.owns(page), page.isOpen, !page.page.isBlockedByScreenTime else {
                throw OxFunctionError(code: "page_unavailable", message: "The live page is unavailable or blocked.", recovery: "Inspect the preserved page and verify the intended user step before requesting interaction. Do not repeat a mutation to prepare another page.")
            }
            let remaining = ContinuousClock.now.duration(to: deadline) / .seconds(1)
            guard remaining > 0 else { throw Service.EvalError.navigationTimeout(15) }
            if !page.isReady || page.page.isLoading {
                Log.service.info("Service.handoff waiting domain=\(service.domain) page=\(page.logLabel) phase=\(page.navigationPhase.logLabel)")
            }
            try await page.waitForNavigationReady(timeout: remaining)
            try Task.checkCancellation()
            guard service.owns(page), page.isOpen, !page.page.isBlockedByScreenTime,
                  let scheme = page.page.url?.scheme?.lowercased(), ["http", "https"].contains(scheme) else {
                throw Service.EvalError.notActive
            }
            guard page.isReady, !page.page.isLoading else {
                Log.service.info("Service.handoff retry domain=\(service.domain) page=\(page.logLabel) phase=\(page.navigationPhase.logLabel)")
                continue
            }
            Log.service.info("Service.handoff preflight domain=\(service.domain) page=\(page.logLabel) nav=\(page.navigationGeneration) ready=true")
            return
        }
    }

    func invokeStandardServiceAction(_ service: Service, actionID: String, purpose: String) async throws -> JSONValue? {
        if ["credentialStatus", "connectionStatus", "permissionStatus"].contains(actionID) {
            guard serviceManager.actionPolicy(for: Actions.serviceCheckAccess, default: .allow) == .allow else {
                throw OxFunctionError(code: "permission_denied", message: "Status inspection is blocked by the existing access-check policy.", recovery: "Stop. Do not bypass the policy through another action.")
            }
            let auth: Service.Auth
            switch service.implementation {
            case .api(let api): auth = try api.authorization.configuredAccess()
            case .mcp(let mcp): auth = try await mcp.checkAccess()
            case .web, .iOS: auth = try await service.readAccess()
            }
            try Task.checkCancellation()
            service.setAuth(auth)
            let state: String
            switch auth {
            case .notRequired: state = "notRequired"
            case .authorized: state = "authorized"
            case .authorizationRequired: state = "authorizationRequired"
            case .notAuthorized: state = "denied"
            case .observed(let observation): state = observation.value == .signedIn ? "configured" : "notConfigured"
            default: throw RuntimeError.bridge("Access could not be determined")
            }
            return .object(["state": .string(state)])
        }
        try await requireApproval(action: Actions.serviceLogin, args: ["domain": service.domain], purpose: purpose)
        if !service.supportsAuthentication {
            return .object(["completed": .bool(true), "completion": .string("notRequired"), "state": .string("notRequired")])
        }
        let result = try await requestServiceSetup(service)
        guard let observedState = result.objectValue?["state"]?.stringValue else {
            throw RuntimeError.bridge("Setup returned no state evidence")
        }
        let state: String
        if service.isAPIService {
            switch observedState {
            case "signedIn": state = "configured"
            case "signedOut": state = "notConfigured"
            default: state = observedState
            }
        } else { state = observedState }
        let completion = service.auth == .notRequired ? "notRequired" : service.isAPIService ? "configured" : "authorized"
        return .object(["completed": .bool(true), "completion": .string(completion), "state": .string(state)])
    }

    private func requestServiceSetup(_ service: Service) async throws -> JSONValue {
        await service.checkAccess(policy: .current, reason: .modelLogin)
        if service.auth == .notRequired || service.loginState.isAuthenticated {
            Log.session.info("bridge.service.login setup unnecessary domain=\(service.domain) auth=\(service.loginState.rawValue)")
            return service.accessResult()
        }
        let control = ServiceControl.login(domain: service.domain, serviceName: service.title)
        Log.session.info("bridge.service.login handoff domain=\(service.domain) auth=\(service.loginState.rawValue)")
        guard await presentControl(control, service) != nil else {
            throw OxFunctionError(code: "handoff_incomplete", message: "Login did not finish: the user tapped Cancel or closed the login page, or sign-in did not complete. \(service.title) is still not signed in.", recovery: "Tell the user login was not completed. Do not reopen login automatically; ask whether they want to try again, then inspect the service's login state before retrying.")
        }
        try Task.checkCancellation()
        return service.accessResult()
    }

    private func serviceSnapshot(_ service: Service) throws -> JSONValue {
        var fields = try Self.serviceSnapshotFields(service, attached: attachedDomains().contains(service.domain))
        if service.definition.mcpEndpoint != nil {
            fields["faviconUrl"] = service.definition.faviconURL.map { .string($0.absoluteString) } ?? .null
        }
        if service.isWebService, let login = service.definition.action(WebSessionContract.loginAction, includingStandard: true),
           let url = login.baseURL ?? service.definition.baseURL {
            fields["signInUrl"] = .string(url.absoluteString)
        }
        return .object(fields)
    }

    static func serviceSnapshotFields(_ service: Service, attached: Bool) throws -> [String: JSONValue] {
        guard case .object(var fields) = try encodeToJSON(service.snapshot(attached: attached)) else {
            throw RuntimeError.bridge("service snapshot is not an object")
        }
        fields["kind"] = .string(serviceKind(service))
        if let endpoint = service.definition.mcpEndpoint {
            fields["endpoint"] = .string(endpoint.absoluteString)
            fields["transport"] = .string(service.definition.mcpTransport?.rawValue ?? "auto")
        }
        if case .repository(let id, let provenance) = service.definition.source {
            fields["repository"] = .string(id)
            fields["repositoryProvenance"] = .string(provenance.rawValue)
        }
        return fields
    }

    static func serviceKind(_ service: Service) -> String {
        if service.isIOSService { return "ios" }
        if service.isAPIService { return "api" }
        if service.isMCPService { return "mcp" }
        return "web"
    }

    private static func manifestPath(_ service: Service) -> String {
        let kind = serviceKind(service)
        let repository: String
        if case .repository(let id, _) = service.definition.source { repository = id }
        else { repository = service.isIOSService ? Repository.bundledID : Repository.localID }
        let identity = service.domain.hasPrefix("ios:") ? String(service.domain.dropFirst(4)) : service.domain
        return "repositories/\(repository)/\(kind)/\(identity)/service.json"
    }

    private struct ServiceFindResult: Encodable {
        struct MatchedAction: Encodable {
            let id: String
            let label: String
        }

        let domain: String
        let kind: String
        let manifestPath: String
        let repository: String?
        let repositoryProvenance: String?
        let name: String
        let description: String?
        let login: Service.LoginState
        let attached: Bool
        let matchedAction: MatchedAction?

        init(match: ServiceManager.ServiceMatch, attached: Bool, kind: String) {
            let snapshot = match.service.snapshot(attached: attached)
            domain = snapshot.domain
            self.kind = kind
            manifestPath = ServiceOperations.manifestPath(match.service)
            if case .repository(let id, let provenance) = match.service.definition.source {
                repository = id
                repositoryProvenance = provenance.rawValue
            } else {
                repository = nil
                repositoryProvenance = nil
            }
            name = snapshot.name
            description = snapshot.description
            login = snapshot.login
            self.attached = snapshot.attached
            matchedAction = match.matchedActionID.flatMap { id in
                match.matchedAction.map { MatchedAction(id: id, label: $0) }
            }
        }
    }
}

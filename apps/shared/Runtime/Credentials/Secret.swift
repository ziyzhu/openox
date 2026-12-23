import CryptoKit
import Foundation
import Security
import Synchronization

nonisolated enum SecretConsumerKind: String, Codable, Sendable {
    case provider
    case apiService
    case repository = "repositoryPublication"
}

nonisolated enum SecretEntryOrigin: Codable, Sendable {
    case named
    case generatedFor(SecretConsumerKind, String)
}

nonisolated enum SecretUsePolicy: String, Codable, Sendable {
    case reusable
    case repositoryOnly = "publicationOnly"
}

nonisolated enum SecretType: String, Codable, Sendable, CaseIterable, Identifiable {
    case account
    case apiKey
    case token

    var id: String { rawValue }

    var fields: [String] {
        switch self {
        case .account: ["username", "password"]
        case .apiKey: ["apiKey"]
        case .token: ["token"]
        }
    }

    static func matching(_ names: some Collection<String>) -> SecretType? {
        let names = Set(names)
        return allCases.first { Set($0.fields) == names }
    }
}

nonisolated struct SecretAccess: Codable, Sendable, Equatable {
    let consumer: String
    var policy: ActionPolicy
}

nonisolated struct SecretEntry: Codable, Sendable {
    let key: String
    var displayName: String
    let origin: SecretEntryOrigin
    let usePolicy: SecretUsePolicy
    var type: SecretType?
    var serviceID: String?
    var access: [SecretAccess]?
    var accountIdentity: String?

    func isAssociated(with namespace: String) -> Bool {
        serviceID == namespace || (access ?? []).contains {
            $0.consumer == namespace || $0.consumer.hasPrefix("\(namespace):")
        } || (type == .account && serviceID.map { Secret.sameWebSite($0, namespace) } == true)
    }
}

nonisolated struct SecretBinding: Codable, Sendable {
    let consumerKind: SecretConsumerKind
    let consumerID: String
    let secretKey: String
    let destination: String
    let configurationFingerprint: String
    let requiredFields: [String]
}

nonisolated struct SecretIndex: Codable, Sendable {
    var version = 1
    var entries: [SecretEntry] = []
    var bindings: [SecretBinding] = []

    static func load() throws -> Self {
        guard isItemized else { return try load(from: AppStoragePaths.secretIndex) }
        var value = Self()
        value.entries = try items(prefix: entryPrefix).sorted { $0.key < $1.key }
        let keys = Set(value.entries.map(\.key))
        let bindings: [SecretBinding] = try items(prefix: bindingPrefix)
        value.bindings = bindings.filter { keys.contains($0.secretKey) }
        if value.bindings.count != bindings.count {
            Log.app.info("SecretIndex.load awaitingEntries bindings=\(bindings.count - value.bindings.count)")
        }
        return value
    }

    static func load(from url: URL) throws -> Self {
        guard FileManager.default.fileExists(atPath: url.path) else { return Self() }
        let value = try JSONDecoder().decode(Self.self, from: Data(contentsOf: url))
        try value.validate()
        return value
    }

    func save() throws {
        guard Self.isItemized else { return try save(to: AppStoragePaths.secretIndex) }
        try validate()
        let stored = try Self.load().encodedItems()
        let next = try encodedItems()
        for (account, item) in next where stored[account] != item {
            try Credentials.setSecretChecked(item, for: account)
        }
        for account in stored.keys where next[account] == nil {
            try Credentials.deleteSecretChecked(for: account)
        }
    }

    func save(to url: URL) throws {
        try validate()
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.prettyPrinted, .sortedKeys]
        try FileManager.default.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
        try encoder.encode(self).write(to: url, options: .atomic)
    }

    static let valuePrefix = "secret:"
    private static let entryPrefix = "secret-entry:"
    private static let bindingPrefix = "secret-binding:"
    private static var isItemized: Bool { Device.syncsKeychain && StorageRoot.currentScope?.profileID != nil }

    static func entry(_ key: String) throws -> SecretEntry? {
        guard isItemized else { return try load().entries.first { $0.key == key } }
        return try item(entryPrefix + key)
    }

    static func binding(_ kind: SecretConsumerKind, _ id: String) throws -> SecretBinding? {
        guard isItemized else { return try load().bindings.first { $0.consumerKind == kind && $0.consumerID == id } }
        return try item("\(bindingPrefix)\(kind.rawValue):\(id)")
    }

    static func isArriving(_ key: String) throws -> Bool {
        try isItemized && Credentials.isSynced(entryPrefix + key) && Credentials.secretChecked(for: valuePrefix + key) == nil
    }

    private static func item<Item: Decodable>(_ account: String) throws -> Item? {
        guard let raw = try Credentials.secretChecked(for: account) else { return nil }
        return try JSONDecoder().decode(Item.self, from: Data(raw.utf8))
    }

    private static func items<Item: Decodable>(prefix: String) throws -> [Item] {
        try Credentials.secretsChecked(prefix: prefix).values.compactMap { raw in
            do { return try JSONDecoder().decode(Item.self, from: Data(raw.utf8)) }
            catch {
                Log.app.error("SecretIndex.load skipped family=\(prefix) reason=undecodable", error: error)
                return nil
            }
        }
    }

    func encodedItems() throws -> [String: String] {
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.sortedKeys]
        var items: [String: String] = [:]
        for entry in entries {
            items[Self.entryPrefix + entry.key] = String(decoding: try encoder.encode(entry), as: UTF8.self)
        }
        for binding in bindings {
            items["\(Self.bindingPrefix)\(binding.consumerKind.rawValue):\(binding.consumerID)"] = String(decoding: try encoder.encode(binding), as: UTF8.self)
        }
        return items
    }

    mutating func adopt(_ other: SecretIndex) -> Int {
        let keys = Set(entries.map(\.key))
        let consumers = Set(bindings.map { "\($0.consumerKind.rawValue):\($0.consumerID)" })
        let added = other.entries.filter { !keys.contains($0.key) }
        entries += added
        bindings += other.bindings.filter { !consumers.contains("\($0.consumerKind.rawValue):\($0.consumerID)") }
        return other.entries.count - added.count
    }

    func validate() throws {
        guard version == 1,
              Set(entries.map(\.key)).count == entries.count,
              Set(bindings.map { "\($0.consumerKind.rawValue):\($0.consumerID)" }).count == bindings.count else {
            throw RuntimeError.bridge("Secret metadata is incompatible")
        }
        let keys = Set(entries.map(\.key))
        for entry in entries {
            try Secret.validateKey(entry.key)
            try Secret.validateDisplayName(entry.displayName)
            let access = entry.access ?? []
            guard entry.serviceID.map({ !$0.isEmpty }) ?? true,
                  access.allSatisfy({ !$0.consumer.isEmpty }),
                  Set(access.map(\.consumer)).count == access.count,
                  access.isEmpty || entry.usePolicy == .reusable else {
                throw RuntimeError.bridge("Secret access metadata is invalid")
            }
        }
        guard bindings.allSatisfy({ keys.contains($0.secretKey) && !$0.consumerID.isEmpty && !$0.destination.isEmpty }) else {
            throw RuntimeError.bridge("Secret binding metadata is invalid")
        }
    }
}

nonisolated enum Secret {
    static let indexKey = "secret.index"
    private static let publicationKey = "ox.repository.github"
    private static let publicationID = "openox"
    private static let publicationDestination = "https://api.github.com"
    private static let lock = Mutex(())

    static func entries() throws -> [SecretEntry] {
        try index().entries
    }

    static func userManagedEntries() throws -> [SecretEntry] {
        try entries().filter { entry in
            if case .generatedFor(.provider, _) = entry.origin { return false }
            return true
        }
    }

    static func entry(key: String) throws -> SecretEntry? {
        try SecretIndex.entry(key)
    }

    static func binding(kind: SecretConsumerKind, id: String) throws -> SecretBinding? {
        try SecretIndex.binding(kind, id)
    }

    static func isArriving(key: String) -> Bool {
        (try? SecretIndex.isArriving(key)) ?? false
    }

    static func bindings(for key: String) throws -> [SecretBinding] {
        try index().bindings.filter { $0.secretKey == key }
    }

    static func value(key: String) throws -> String? {
        try validateKey(key)
        guard try entry(key: key) != nil else { return nil }
        return try Credentials.secretChecked(for: "secret:\(key)")
    }

    static func set(key: String, displayName: String, value: String, origin: SecretEntryOrigin = .named,
                    usePolicy: SecretUsePolicy = .reusable, type: SecretType? = nil, serviceID: String? = nil) throws {
        try validateKey(key)
        if key.hasPrefix("ox."), case .named = origin {
            throw RuntimeError.bridge("Secret key is reserved")
        }
        try validateDisplayName(displayName)
        let fields = try validateJSON(value)
        let inferred = SecretType.matching(fields.keys)
        if let type, type != inferred {
            throw RuntimeError.bridge("Secret value must contain exactly the \(type.rawValue) fields")
        }
        try lock.withLock { _ in
            var current = try index()
            if let position = current.entries.firstIndex(where: { $0.key == key }) {
                guard current.entries[position].usePolicy == usePolicy else {
                    throw RuntimeError.bridge("Secret entry policy cannot be changed")
                }
                if let existing = current.entries[position].type, existing != inferred {
                    throw RuntimeError.bridge("Secret value must contain exactly the \(existing.rawValue) fields")
                }
                current.entries[position].displayName = displayName
                current.entries[position].type = inferred
                if let serviceID { current.entries[position].serviceID = serviceID }
                for binding in current.bindings where binding.secretKey == key {
                    guard binding.requiredFields.allSatisfy({ fields[$0] is String }) else {
                        throw RuntimeError.bridge("Secret value is missing fields required by a consumer")
                    }
                }
            } else {
                current.entries.append(SecretEntry(key: key, displayName: displayName,
                                                  origin: origin, usePolicy: usePolicy,
                                                  type: inferred, serviceID: serviceID))
            }
            try Credentials.setSecretChecked(value, for: "secret:\(key)")
            guard try Credentials.secretChecked(for: "secret:\(key)") == value else {
                throw RuntimeError.bridge("Secret entry could not be verified")
            }
            try save(current)
        }
    }

    static func setTyped(key: String, displayName: String, type: SecretType, serviceID: String?,
                         values: [String: String], origin: SecretEntryOrigin = .named,
                         usePolicy: SecretUsePolicy = .reusable) throws {
        guard Set(values.keys) == Set(type.fields), type.fields.allSatisfy({ !(values[$0] ?? "").isEmpty }) else {
            throw RuntimeError.bridge("Enter every \(type.rawValue) field")
        }
        let data = try JSONSerialization.data(withJSONObject: values, options: [.sortedKeys])
        try set(key: key, displayName: displayName, value: String(decoding: data, as: UTF8.self),
                origin: origin, usePolicy: usePolicy, type: type, serviceID: serviceID)
    }

    static func domain(of serviceID: String) -> String {
        serviceID.split(separator: ":", maxSplits: 1).last.map(String.init) ?? serviceID
    }

    static func webSite(of serviceID: String) -> String? {
        guard serviceID.hasPrefix("web:") else { return nil }
        return ServiceWebsiteDataCoordinator.site(for: domain(of: serviceID))
    }

    static func sameWebSite(_ lhs: String, _ rhs: String) -> Bool {
        guard let site = webSite(of: lhs) else { return false }
        return site == webSite(of: rhs)
    }

    static func displayName(type: SecretType, serviceID: String?, key: String, values: [String: String]) -> String {
        if type == .account, let username = values["username"], !username.isEmpty {
            return String(username.prefix(80))
        }
        return String((serviceID.map(domain(of:)) ?? key).prefix(80))
    }

    static func fields(key: String) throws -> [String: String]? {
        guard let value = try value(key: key) else { return nil }
        guard let object = try JSONSerialization.jsonObject(with: Data(value.utf8)) as? [String: String] else {
            throw RuntimeError.bridge("Secret value is unavailable")
        }
        return object
    }

    static func inferMissingTypes() throws {
        try lock.withLock { _ in
            var current = try index()
            var changed = 0
            for position in current.entries.indices where current.entries[position].type == nil {
                guard let value = try Credentials.secretChecked(for: "secret:\(current.entries[position].key)"),
                      let object = try? JSONSerialization.jsonObject(with: Data(value.utf8)) as? [String: String],
                      let type = SecretType.matching(object.keys) else { continue }
                current.entries[position].type = type
                changed += 1
            }
            guard changed > 0 else { return }
            try save(current)
            Log.app.info("Secret.inferTypes typed=\(changed)")
        }
    }

    static func mapFields(key: String, type: SecretType, from mapping: [String: String]) throws {
        try lock.withLock { _ in
            var current = try index()
            guard let position = current.entries.firstIndex(where: { $0.key == key }),
                  current.entries[position].type == nil,
                  let raw = try Credentials.secretChecked(for: "secret:\(key)"),
                  let stored = try JSONSerialization.jsonObject(with: Data(raw.utf8)) as? [String: String] else {
                throw RuntimeError.bridge("Secret entry does not need setup")
            }
            var values: [String: String] = [:]
            for field in type.fields {
                guard let source = mapping[field], let value = stored[source], !value.isEmpty else {
                    throw RuntimeError.bridge("Choose a stored field for \(field)")
                }
                values[field] = value
            }
            for binding in current.bindings where binding.secretKey == key {
                guard binding.requiredFields.allSatisfy({ values[$0] != nil }) else {
                    throw RuntimeError.bridge("This mapping drops a field a connection requires")
                }
            }
            let data = try JSONSerialization.data(withJSONObject: values, options: [.sortedKeys])
            let value = String(decoding: data, as: UTF8.self)
            try Credentials.setSecretChecked(value, for: "secret:\(key)")
            current.entries[position].type = type
            try save(current)
            Log.app.info("Secret.mapFields key=\(key) type=\(type.rawValue)")
        }
    }

    static func associatedEntries(namespace: String) throws -> [SecretEntry] {
        try entries().filter { $0.type != nil && $0.usePolicy == .reusable && $0.isAssociated(with: namespace) }
    }

    static func setAccess(key: String, consumer: String, policy: ActionPolicy?) throws {
        try lock.withLock { _ in
            var current = try index()
            guard let position = current.entries.firstIndex(where: { $0.key == key }),
                  current.entries[position].usePolicy == .reusable else {
                throw RuntimeError.bridge("Secret entry was not found")
            }
            var access = current.entries[position].access ?? []
            access.removeAll { $0.consumer == consumer }
            if let policy { access.append(SecretAccess(consumer: consumer, policy: policy)) }
            current.entries[position].access = access.isEmpty ? nil : access.sorted { $0.consumer < $1.consumer }
            try save(current)
            Log.app.info("Secret.access key=\(key) consumer=\(consumer) policy=\(policy?.rawValue ?? "removed")")
        }
    }

    static func delete(key: String) throws {
        try lock.withLock { _ in
            var current = try index()
            try Credentials.deleteSecretChecked(for: "secret:\(key)")
            current.bindings.removeAll { $0.secretKey == key }
            current.entries.removeAll { $0.key == key }
            try save(current)
        }
    }

    static func bind(_ binding: SecretBinding) throws {
        try lock.withLock { _ in
            var current = try index()
            guard let entry = current.entries.first(where: { $0.key == binding.secretKey }),
                  try Credentials.secretChecked(for: "secret:\(binding.secretKey)") != nil else {
                throw RuntimeError.bridge("Secret entry is unavailable")
            }
            guard entry.usePolicy == .reusable || binding.consumerKind == .repository else {
                throw RuntimeError.bridge("Secret entry cannot be assigned to this consumer")
            }
            let previous = current.bindings.first {
                $0.consumerKind == binding.consumerKind && $0.consumerID == binding.consumerID
            }
            current.bindings.removeAll {
                $0.consumerKind == binding.consumerKind && $0.consumerID == binding.consumerID
            }
            current.bindings.append(binding)
            try save(current)
            if let previous, previous.secretKey != binding.secretKey,
               let oldEntry = current.entries.first(where: { $0.key == previous.secretKey }),
               case .generatedFor(binding.consumerKind, binding.consumerID) = oldEntry.origin,
               !current.bindings.contains(where: { $0.secretKey == oldEntry.key }) {
                try Credentials.deleteSecretChecked(for: "secret:\(oldEntry.key)")
                current.entries.removeAll { $0.key == oldEntry.key }
                try save(current)
            }
        }
    }

    static func unbind(_ kind: SecretConsumerKind, id: String) throws {
        try lock.withLock { _ in
            var current = try index()
            let removed = current.bindings.filter { $0.consumerKind == kind && $0.consumerID == id }
            current.bindings.removeAll { $0.consumerKind == kind && $0.consumerID == id }
            try save(current)
            for binding in removed {
                guard let entry = current.entries.first(where: { $0.key == binding.secretKey }),
                      case .generatedFor(kind, id) = entry.origin,
                      !current.bindings.contains(where: { $0.secretKey == entry.key }) else { continue }
                try Credentials.deleteSecretChecked(for: "secret:\(entry.key)")
                current.entries.removeAll { $0.key == entry.key }
                try save(current)
            }
        }
    }

    static func providerKey(for credentialID: String) -> String? {
        guard let binding = try? binding(kind: .provider, id: credentialID) else { return nil }
        if credentialID.hasPrefix("custom:") {
            guard let catalog = try? ProviderCatalog.load(),
                  let definition = catalog.providers.first(where: { $0.id == credentialID }),
                  binding.configurationFingerprint == providerFingerprint(definition),
                  binding.destination == definition.url.absoluteString else { return nil }
        }
        guard
              let value = try? Credentials.secretChecked(for: "secret:\(binding.secretKey)"),
              let data = value.data(using: .utf8),
              let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else { return nil }
        guard let apiKey = object["apiKey"] as? String, !apiKey.isEmpty else { return nil }
        return apiKey
    }

    static func saveProviderKey(_ value: String, definition: ProviderDefinition) throws {
        let credential = value.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !credential.isEmpty else { throw RuntimeError.bridge("A credential is required") }
        let digest = SHA256.hash(data: Data(definition.credentialID.utf8))
            .map { String(format: "%02x", $0) }.joined().prefix(24)
        let key = try generatedKey(base: "ox.provider.\(digest)", kind: .provider,
                                   id: definition.credentialID)
        let data = try JSONSerialization.data(withJSONObject: ["apiKey": credential], options: [.sortedKeys])
        let json = String(decoding: data, as: UTF8.self)
        let displayName = definition.name.hasSuffix(" API")
            ? "\(definition.name) key"
            : "\(definition.name.replacingOccurrences(of: " API ·", with: " ·")) API key"
        try set(key: key, displayName: displayName, value: json,
                origin: .generatedFor(.provider, definition.credentialID))
        try bindProvider(key: key, definition: definition)
    }

    static func bindProvider(key: String, definition: ProviderDefinition) throws {
        guard let value = try value(key: key),
              let data = value.data(using: .utf8),
              let object = try JSONSerialization.jsonObject(with: data) as? [String: Any],
              let apiKey = object["apiKey"] as? String, !apiKey.isEmpty else {
            throw RuntimeError.bridge("Secret entry must contain a nonempty apiKey")
        }
        let binding = SecretBinding(consumerKind: .provider, consumerID: definition.credentialID,
                                   secretKey: key, destination: definition.url.absoluteString,
                                   configurationFingerprint: providerFingerprint(definition),
                                   requiredFields: ["apiKey"])
        try bind(binding)
    }

    static func apiServiceCredential(id: String, fingerprint: String, auth: APIServiceAuth) throws -> (String, String?)? {
        guard let binding = try binding(kind: .apiService, id: id),
              binding.configurationFingerprint == fingerprint,
              let value = try value(key: binding.secretKey),
              let data = value.data(using: .utf8),
              let fields = try JSONSerialization.jsonObject(with: data) as? [String: Any] else { return nil }
        switch auth {
        case .apiKey:
            guard let secret = fields["apiKey"] as? String, !secret.isEmpty else { return nil }
            return (secret, nil)
        case .bearer:
            guard let secret = fields["token"] as? String, !secret.isEmpty else { return nil }
            return (secret, nil)
        case .basic:
            guard let secret = fields["password"] as? String,
                  let username = fields["username"] as? String else { return nil }
            return (secret, username)
        case .none, .oauth: return nil
        }
    }

    static func saveAPIServiceCredential(_ credential: APIServiceCredential, id: String,
                                         displayName: String, destination: String,
                                         auth: APIServiceAuth) throws {
        let fields: [String: String]
        switch auth {
        case .apiKey: fields = ["apiKey": credential.secret]
        case .bearer: fields = ["token": credential.secret]
        case .basic: fields = ["username": credential.username ?? "", "password": credential.secret]
        case .none, .oauth: throw RuntimeError.bridge("Managed OAuth is not a secret entry")
        }
        let data = try JSONSerialization.data(withJSONObject: fields, options: [.sortedKeys])
        let key = try generatedKey(base: "ox.api-service.\(id.prefix(24))", kind: .apiService, id: id)
        try set(key: key, displayName: displayName, value: String(decoding: data, as: UTF8.self),
                origin: .generatedFor(.apiService, id))
        try bind(SecretBinding(consumerKind: .apiService, consumerID: id, secretKey: key,
                              destination: destination, configurationFingerprint: credential.binding,
                              requiredFields: fields.keys.sorted()))
    }

    static func providerFingerprint(_ definition: ProviderDefinition) -> String {
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.sortedKeys]
        let authentication = (try? encoder.encode(definition.auth)) ?? Data()
        let input = Data(definition.id.utf8) + Data(definition.url.absoluteString.utf8) + authentication
        return SHA256.hash(data: input).map { String(format: "%02x", $0) }.joined()
    }

    static func publicationToken() -> String? {
        guard let binding = try? binding(kind: .repository, id: publicationID),
              binding.secretKey == publicationKey,
              binding.destination == publicationDestination,
              binding.configurationFingerprint == publicationID,
              let entry = try? entry(key: publicationKey), entry.usePolicy == .repositoryOnly,
              let value = try? value(key: publicationKey),
              let data = value.data(using: .utf8),
              let fields = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else { return nil }
        return fields["token"] as? String
    }

    static func savePublicationToken(_ token: String, displayName: String = "OpenOx GitHub publication token") throws {
        let data = try JSONSerialization.data(withJSONObject: ["token": token], options: [.sortedKeys])
        try set(key: publicationKey, displayName: displayName,
                value: String(decoding: data, as: UTF8.self),
                origin: .generatedFor(.repository, publicationID), usePolicy: .repositoryOnly)
        try bind(SecretBinding(consumerKind: .repository, consumerID: publicationID,
                              secretKey: publicationKey, destination: publicationDestination,
                              configurationFingerprint: publicationID, requiredFields: ["token"]))
    }

    static func repositoryToken(repositoryID: String, origin: URL) -> String? {
        guard let binding = try? binding(kind: .repository, id: repositorySourceID(repositoryID)),
              binding.destination == repositoryDestination(origin),
              binding.configurationFingerprint == origin.absoluteString,
              let entry = try? entry(key: binding.secretKey), entry.usePolicy == .repositoryOnly,
              let fields = try? fields(key: binding.secretKey) else { return nil }
        return fields["token"]
    }

    static func saveRepositoryToken(_ token: String, repositoryID: String, origin: URL) throws {
        let key = "ox.repository.\(repositoryID)"
        let name = String("\(origin.host() ?? "")\(origin.path())".prefix(80))
        try setTyped(key: key, displayName: name, type: .token, serviceID: nil, values: ["token": token],
                     origin: .generatedFor(.repository, repositorySourceID(repositoryID)), usePolicy: .repositoryOnly)
        try bind(SecretBinding(consumerKind: .repository, consumerID: repositorySourceID(repositoryID),
                              secretKey: key, destination: repositoryDestination(origin),
                              configurationFingerprint: origin.absoluteString, requiredFields: ["token"]))
    }

    static func removeRepositoryToken(repositoryID: String) throws {
        try unbind(.repository, id: repositorySourceID(repositoryID))
    }

    private static func repositorySourceID(_ repositoryID: String) -> String {
        "source:\(repositoryID)"
    }

    private static func repositoryDestination(_ origin: URL) -> String {
        "https://\(origin.host() ?? "")"
    }

    static func validateKey(_ key: String) throws {
        guard key.utf8.count <= 128,
              key.range(of: "^[A-Za-z0-9][A-Za-z0-9._-]*$", options: .regularExpression) != nil else {
            throw RuntimeError.bridge("Invalid secret key")
        }
    }

    static func validateDisplayName(_ name: String) throws {
        guard !name.isEmpty, name.unicodeScalars.count <= 80,
              name == name.precomposedStringWithCanonicalMapping else {
            throw RuntimeError.bridge("Invalid secret display name")
        }
    }

    private static func validateJSON(_ value: String) throws -> [String: Any] {
        guard value.utf8.count <= 16_384, let data = value.data(using: .utf8),
              let fields = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
              !fields.isEmpty,
              fields.allSatisfy({ !$0.key.isEmpty && $0.value is String }) else {
            throw RuntimeError.bridge("Secret value must be a flat JSON object of string fields")
        }
        var validator = SecretJSONValidator(bytes: Array(data))
        try validator.validate()
        return fields
    }

    private static func index() throws -> SecretIndex {
        try SecretIndex.load()
    }

    private static func save(_ index: SecretIndex) throws {
        try index.save()
    }

    private static func generatedKey(base: String, kind: SecretConsumerKind, id: String) throws -> String {
        let current = try index()
        if let binding = current.bindings.first(where: { $0.consumerKind == kind && $0.consumerID == id }),
           let entry = current.entries.first(where: { $0.key == binding.secretKey }),
           case .generatedFor(kind, id) = entry.origin,
           current.bindings.filter({ $0.secretKey == entry.key }).count == 1 {
            return entry.key
        }
        guard current.entries.contains(where: { $0.key == base }) else { return base }
        return "\(base).\(UUID().uuidString.lowercased())"
    }
}

nonisolated private struct SecretJSONValidator {
    let bytes: [UInt8]
    private var position = 0

    init(bytes: [UInt8]) {
        self.bytes = bytes
    }

    mutating func validate() throws {
        skipWhitespace()
        guard take(123) else { throw RuntimeError.bridge("Secret value must be a JSON object") }
        try object(depth: 1)
        skipWhitespace()
        guard position == bytes.count else { throw RuntimeError.bridge("Secret JSON has trailing content") }
    }

    private mutating func object(depth: Int) throws {
        guard depth <= 8 else { throw RuntimeError.bridge("Secret JSON is too deeply nested") }
        skipWhitespace()
        if take(125) { return }
        var keys: Set<String> = []
        while true {
            skipWhitespace()
            let key = try string()
            guard keys.insert(key).inserted else { throw RuntimeError.bridge("Secret JSON has duplicate fields") }
            skipWhitespace()
            guard take(58) else { throw RuntimeError.bridge("Secret JSON is invalid") }
            try value(depth: depth)
            skipWhitespace()
            if take(125) { return }
            guard take(44) else { throw RuntimeError.bridge("Secret JSON is invalid") }
        }
    }

    private mutating func array(depth: Int) throws {
        guard depth <= 8 else { throw RuntimeError.bridge("Secret JSON is too deeply nested") }
        skipWhitespace()
        if take(93) { return }
        while true {
            try value(depth: depth)
            skipWhitespace()
            if take(93) { return }
            guard take(44) else { throw RuntimeError.bridge("Secret JSON is invalid") }
        }
    }

    private mutating func value(depth: Int) throws {
        skipWhitespace()
        guard position < bytes.count else { throw RuntimeError.bridge("Secret JSON is invalid") }
        if take(123) { try object(depth: depth + 1); return }
        if take(91) { try array(depth: depth + 1); return }
        if bytes[position] == 34 { _ = try string(); return }
        let start = position
        while position < bytes.count, ![44, 93, 125, 9, 10, 13, 32].contains(bytes[position]) {
            position += 1
        }
        guard position > start,
              (try? JSONSerialization.jsonObject(with: Data(bytes[start..<position]), options: .fragmentsAllowed)) != nil else {
            throw RuntimeError.bridge("Secret JSON is invalid")
        }
    }

    private mutating func string() throws -> String {
        guard take(34) else { throw RuntimeError.bridge("Secret JSON is invalid") }
        let start = position - 1
        while position < bytes.count {
            let byte = bytes[position]
            position += 1
            if byte == 92 {
                guard position < bytes.count else { break }
                position += 1
            } else if byte == 34 {
                let data = Data(bytes[start..<position])
                guard let value = try? JSONSerialization.jsonObject(with: data, options: .fragmentsAllowed) as? String else {
                    throw RuntimeError.bridge("Secret JSON is invalid")
                }
                return value
            }
        }
        throw RuntimeError.bridge("Secret JSON is invalid")
    }

    private mutating func skipWhitespace() {
        while position < bytes.count, [9, 10, 13, 32].contains(bytes[position]) { position += 1 }
    }

    private mutating func take(_ byte: UInt8) -> Bool {
        guard position < bytes.count, bytes[position] == byte else { return false }
        position += 1
        return true
    }
}

import Foundation
import Observation

nonisolated struct UserInputField: Sendable, Equatable, Identifiable {
    enum Kind: String, Sendable {
        case text
        case secure
        case code
    }

    enum ContentType: String, Sendable {
        case username
        case password
        case oneTimeCode
    }

    enum Storage: Sendable, Equatable {
        case plain
        case oneTime(serviceID: String)
        case secret(key: String, serviceID: String)
    }

    let name: String
    let label: String
    let kind: Kind
    let prefill: String?
    let contentType: ContentType?
    let storage: Storage

    var id: String { name }

    var serviceID: String? {
        switch storage {
        case .plain: nil
        case .oneTime(let serviceID), .secret(_, let serviceID): serviceID
        }
    }

    static func parse(_ value: JSONValue) throws -> [UserInputField] {
        guard let items = value.arrayValue, (1...6).contains(items.count) else {
            throw RuntimeError.bridge("ox.user.input: fields must contain 1-6 items")
        }
        let fields = try items.map(parseField)
        guard Set(fields.map(\.name)).count == fields.count else {
            throw RuntimeError.bridge("ox.user.input: field names must be unique")
        }
        try validateSecrets(fields)
        return fields
    }

    private static func parseField(_ item: JSONValue) throws -> UserInputField {
        guard let object = item.objectValue,
              let name = object["name"]?.stringValue,
              name.range(of: "^[A-Za-z][A-Za-z0-9_]{0,39}$", options: .regularExpression) != nil,
              let label = object["label"]?.stringValue, (1...80).contains(label.count) else {
            throw RuntimeError.bridge("ox.user.input: each field needs a name and a 1-80 character label")
        }
        let serviceID = object["serviceID"]?.stringValue
        if let serviceID, serviceID.isEmpty || serviceID.count > 300 {
            throw RuntimeError.bridge("ox.user.input: invalid serviceID for \(name)")
        }
        let storage: Storage
        if let key = object["secret"]?.stringValue {
            try Secret.validateKey(key)
            guard !key.hasPrefix("ox.") else { throw RuntimeError.bridge("Secret key is reserved") }
            let owner = try Secret.entry(key: key)?.serviceID
            switch (owner, serviceID) {
            case (let owner?, let serviceID?) where owner != serviceID:
                throw RuntimeError.bridge("ox.user.input: secret \(key) belongs to another service")
            case (let owner?, _), (nil, let owner?):
                storage = .secret(key: key, serviceID: owner)
            case (nil, nil):
                throw RuntimeError.bridge("ox.user.input: new secret \(key) needs the serviceID allowed to read it")
            }
        } else if object["sensitive"]?.boolValue == true {
            guard let serviceID else {
                throw RuntimeError.bridge("ox.user.input: sensitive field \(name) needs the serviceID allowed to read it")
            }
            storage = .oneTime(serviceID: serviceID)
        } else {
            storage = .plain
        }
        let kind = try object["kind"]?.stringValue.map {
            guard let kind = Kind(rawValue: $0) else { throw RuntimeError.bridge("ox.user.input: kind must be text, secure, or code") }
            return kind
        } ?? (storage == .plain ? .text : .secure)
        let contentType = try object["contentType"]?.stringValue.map {
            guard let type = ContentType(rawValue: $0) else {
                throw RuntimeError.bridge("ox.user.input: contentType must be username, password, or oneTimeCode")
            }
            return type
        }
        return UserInputField(name: name, label: label, kind: kind, prefill: object["prefill"]?.stringValue,
                              contentType: contentType, storage: storage)
    }

    private static func validateSecrets(_ fields: [UserInputField]) throws {
        for (key, names) in secretGroups(fields).mapValues({ $0.map(\.name) }) {
            guard SecretType.matching(names) != nil else {
                throw RuntimeError.bridge("ox.user.input: fields for secret \(key) must be named token, apiKey, or username and password")
            }
        }
    }

    static func secretGroups(_ fields: [UserInputField]) -> [String: [UserInputField]] {
        Dictionary(grouping: fields.filter { if case .secret = $0.storage { true } else { false } }) {
            if case .secret(let key, _) = $0.storage { key } else { "" }
        }
    }
}

nonisolated struct UserInputLink: Sendable, Equatable {
    let url: URL
    let label: String

    static func parse(_ value: JSONValue?) throws -> UserInputLink? {
        guard let value, value != .null else { return nil }
        guard let object = value.objectValue, let text = object["url"]?.stringValue, let url = URL(string: text),
              url.scheme?.lowercased() == "https", url.host != nil,
              let label = object["label"]?.stringValue, (1...40).contains(label.count) else {
            throw RuntimeError.bridge("ox.user.input: link needs an https url and a 1-40 character label")
        }
        return UserInputLink(url: url, label: label)
    }
}

@MainActor
@Observable
final class UserInputRequest: Identifiable, Equatable {
    nonisolated let id = UUID()
    let body: String
    let fields: [UserInputField]
    let link: UserInputLink?
    let refusal: String?
    @ObservationIgnored private(set) var submitted: [String: String]?
    @ObservationIgnored private(set) var refused = false

    init(body: String, fields: [UserInputField], link: UserInputLink? = nil, refusal: String? = nil) {
        self.body = body
        self.fields = fields
        self.link = link
        self.refusal = refusal
    }

    func refuse() {
        refused = true
    }

    nonisolated static func == (lhs: UserInputRequest, rhs: UserInputRequest) -> Bool {
        lhs.id == rhs.id
    }

    var isSensitive: Bool {
        fields.contains { $0.storage != .plain }
    }

    var savesSecrets: Bool {
        fields.contains { if case .secret = $0.storage { true } else { false } }
    }

    var serviceDomain: String? {
        fields.compactMap(\.serviceID).first.map(Secret.domain(of:))
    }

    var initialValues: [String: String] {
        fields.reduce(into: [:]) { values, field in values[field.name] = field.prefill }
    }

    func isComplete(_ values: [String: String]) -> Bool {
        fields.allSatisfy {
            let value = values[$0.name] ?? ""
            return !value.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && !value.contains("\r") && !value.contains("\n")
        }
    }

    func submit(_ values: [String: String]) {
        guard isComplete(values) else { return }
        submitted = values
    }

    func take() -> [String: String]? {
        defer { submitted = nil }
        return submitted
    }

    func resolve(_ values: [String: String], scope: UUID) throws -> JSONValue {
        guard isComplete(values) else { throw RuntimeError.bridge("ox.user.input: every field is required") }
        for (key, group) in UserInputField.secretGroups(fields) {
            guard case .secret(_, let serviceID) = group[0].storage else { continue }
            let entries = Dictionary(uniqueKeysWithValues: group.map { ($0.name, values[$0.name] ?? "") })
            guard let type = SecretType.matching(entries.keys) else { throw RuntimeError.bridge("Secret fields do not match a secret type") }
            try Secret.setTyped(key: key, displayName: Secret.displayName(type: type, serviceID: serviceID, key: key, values: entries),
                                type: type, serviceID: serviceID, values: entries)
        }
        var result: [String: JSONValue] = [:]
        for field in fields {
            let text = values[field.name] ?? ""
            switch field.storage {
            case .plain:
                result[field.name] = .string(text)
            case .oneTime(let serviceID):
                result[field.name] = .object([SecretReference.marker: .string(SecretInputs.add(text, serviceID: serviceID, scope: scope))])
            case .secret(let key, _):
                result[field.name] = .object([SecretReference.marker: .string(key), "field": .string(field.name)])
            }
        }
        Log.session.info("UserInput.resolve fields=\(fields.count) sensitive=\(fields.filter { $0.storage != .plain }.count) secrets=\(UserInputField.secretGroups(fields).count)")
        return .object(result)
    }
}

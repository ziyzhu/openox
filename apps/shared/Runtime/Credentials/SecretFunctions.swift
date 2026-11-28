import Foundation

extension Conversation {
    func secretOperation(name: String, arguments: JSONValue, purpose: String) async throws -> JSONValue? {
        guard let fields = arguments.objectValue else { throw RuntimeError.bridge("Invalid Secret arguments") }
        let operation = "ox.secret.\(name)"
        var recorded = fields
        if recorded["value"] != nil { recorded["value"] = .string("[redacted]") }
        return try await tracked(operation, .object(recorded), purpose: purpose) {
            switch name {
            case "list":
                try Secret.inferMissingTypes()
                return .array(try Secret.userManagedEntries().map { entry in
                    let value = try Credentials.secretChecked(for: "secret:\(entry.key)")
                    let fieldNames: [String]
                    if let value {
                        guard let fields = (try? JSONSerialization.jsonObject(with: Data(value.utf8))) as? [String: String] else {
                            throw RuntimeError.bridge("Secret metadata is unavailable")
                        }
                        fieldNames = fields.keys.sorted()
                    } else {
                        fieldNames = []
                    }
                    return .object([
                        "key": .string(entry.key),
                        "displayName": .string(entry.displayName),
                        "fields": .array(fieldNames.map(JSONValue.string)),
                        "available": .bool(value != nil),
                        "type": entry.type.map { .string($0.rawValue) } ?? .null,
                        "serviceID": entry.serviceID.map(JSONValue.string) ?? .null,
                    ])
                })
            case "add":
                guard let key = fields["key"]?.stringValue else { throw RuntimeError.bridge("Secret key is required") }
                try Secret.validateKey(key)
                guard !key.hasPrefix("ox.") else { throw RuntimeError.bridge("Secret key is reserved") }
                guard let type = fields["type"]?.stringValue.flatMap(SecretType.init(rawValue:)) else {
                    throw RuntimeError.bridge("Secret type must be account, apiKey, or token")
                }
                let serviceID = fields["serviceID"]?.stringValue
                if let serviceID, serviceID.isEmpty || serviceID.count > 300 {
                    throw RuntimeError.bridge("Invalid secret serviceID")
                }
                guard let value = fields["value"] else {
                    throw RuntimeError.bridge("ox.secret.add saves a value; collect user input with ox.user.input")
                }
                let values: [String: String]
                if let text = value.stringValue, type.fields.count == 1 {
                    values = [type.fields[0]: text]
                } else if let object = value.objectValue {
                    values = try object.mapValues {
                        guard let text = $0.stringValue else { throw RuntimeError.bridge("Secret value fields must be strings") }
                        return text
                    }
                } else {
                    throw RuntimeError.bridge("Secret value must be a string or an object of \(type.rawValue) fields")
                }
                try Secret.setTyped(key: key, displayName: Secret.displayName(type: type, serviceID: serviceID, key: key, values: values),
                                    type: type, serviceID: serviceID, values: values)
                redactInExecution(values.values)
                Log.app.info("Secret.add key=\(key) type=\(type.rawValue) serviceID=\(serviceID ?? "none")")
                return .object(["key": .string(key), "status": .string("saved")])
            case "delete":
                guard let key = fields["key"]?.stringValue,
                      try Secret.userManagedEntries().contains(where: { $0.key == key }) else { throw RuntimeError.bridge("Secret entry was not found") }
                let answer = await awaitPrompt(prompt: "Delete secret \(key)? Connections using it will need to be set up again.",
                                                options: ["Delete", "Cancel"])
                if answer == "Delete" {
                    try Secret.delete(key: key)
                    return .object(["key": .string(key), "status": .string("deleted")])
                }
                return .object(["key": .string(key), "status": .string("cancelled")])
            default: throw RuntimeError.bridge("Unknown Secret operation")
            }
        }
    }
}

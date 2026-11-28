import Foundation

@MainActor
enum SecretInputs {
    static let prefix = "ox.input."

    struct Entry {
        let scope: UUID
        let serviceID: String
        let value: String
    }

    private static var entries: [String: Entry] = [:]

    static func add(_ value: String, serviceID: String, scope: UUID) -> String {
        let key = prefix + UUID().uuidString.lowercased()
        entries[key] = Entry(scope: scope, serviceID: serviceID, value: value)
        Log.app.info("SecretInputs.add scope=\(scope) serviceID=\(serviceID) count=\(entries.count)")
        return key
    }

    static func entry(_ key: String) -> Entry? {
        entries[key]
    }

    static func clear(scope: UUID) {
        let before = entries.count
        entries = entries.filter { $0.value.scope != scope }
        guard entries.count != before else { return }
        Log.app.info("SecretInputs.clear scope=\(scope) removed=\(before - entries.count)")
    }
}

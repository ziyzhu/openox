import Foundation
import Security
import Synchronization

nonisolated enum Credentials {
    private enum Copy { case device, cloud, any }

    private static let service = AppConfiguration.keychainService
    private static let cache = Mutex<[String: String]>([:])
    private static let secretFamilies = ["secret:", "secret-entry:", "secret-binding:"]
    private static let travelingFamilies = secretFamilies + ["oauth:model-provider:", "oauth:mcp-service:", "oauth:api-service:"]

    static func key(for clientID: String) -> String? {
        Secret.providerKey(for: clientID)
    }

    static func legacyKey(for clientID: String) -> String? {
        secret(for: "api:\(clientID)")
    }

    static func set(_ key: String, for clientID: String) {
        setSecret(key, for: "api:\(clientID)")
    }

    static func clear(for clientID: String) {
        clearSecret(for: "api:\(clientID)")
    }

    static func secret(for account: String) -> String? {
        guard !travels(account) else {
            do { return try secretChecked(for: account) }
            catch {
                Log.agent.error("Credentials.read failed account=\(account)", error: error)
                return nil
            }
        }
        return cache.withLock { cache in
            let key = scoped(account)
            if let cached = cache[key] { return cached.isEmpty ? nil : cached }
            do {
                let value = try secretChecked(for: account)
                cache[key] = value ?? ""
                return value
            } catch {
                Log.agent.error("Credentials.read failed account=\(account)", error: error)
                return nil
            }
        }
    }

    static func setSecret(_ secret: String, for account: String) {
        let trimmed = secret.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { clearSecret(for: account); return }
        cache.withLock { cache in
            let status = write(account, trimmed)
            guard status == errSecSuccess else {
                Log.agent.error("Credentials.set failed account=\(account) status=\(status)")
                return
            }
            cache[scoped(account)] = trimmed
            Log.agent.info("Credentials.set account=\(account) chars=\(trimmed.count)")
        }
    }

    static func setSecretChecked(_ secret: String, for account: String) throws {
        try cache.withLock { cache in
            let status = write(account, secret)
            guard status == errSecSuccess else {
                throw keychainError(status)
            }
            cache[scoped(account)] = secret
        }
    }

    static func secretChecked(for account: String) throws -> String? {
        guard travels(account) else { return try read(scoped(account), .device) }
        return try values(account: scoped(account))[scoped(account)]
    }

    static func secretsChecked(prefix: String) throws -> [String: String] {
        guard let scope = scopePrefix() else { return [:] }
        var found: [String: String] = [:]
        for (account, value) in try values(account: nil) where account.hasPrefix(scope + prefix) {
            found[String(account.dropFirst(scope.count))] = value
        }
        return found
    }

    private static func values(account: String?) throws -> [String: String] {
        var request = rawQuery(account ?? "", .any)
        if account == nil { request.removeValue(forKey: kSecAttrAccount as String) }
        request[kSecMatchLimit as String] = kSecMatchLimitAll
        request[kSecReturnAttributes as String] = true
        request[kSecReturnData as String] = true
        var result: CFTypeRef?
        let status = SecItemCopyMatching(request as CFDictionary, &result)
        if status == errSecItemNotFound { return [:] }
        guard status == errSecSuccess else { throw keychainError(status) }
        var found: [String: (value: String, synced: Bool)] = [:]
        for item in (result as? [[String: Any]]) ?? [] {
            guard let name = item[kSecAttrAccount as String] as? String, let data = item[kSecValueData as String] as? Data,
                  let value = String(data: data, encoding: .utf8) else { continue }
            let synced = (item[kSecAttrSynchronizable as String] as? NSNumber)?.boolValue ?? false
            if synced || found[name] == nil { found[name] = (value, synced) }
        }
        return found.mapValues(\.value)
    }

    static func isSynced(_ account: String) throws -> Bool {
        guard travels(account) else { return false }
        let status = SecItemCopyMatching(rawQuery(scoped(account), .cloud) as CFDictionary, nil)
        guard status == errSecSuccess || status == errSecItemNotFound else { throw keychainError(status) }
        return status == errSecSuccess
    }

    private static func read(_ account: String, _ copy: Copy) throws -> String? {
        var request = rawQuery(account, copy)
        request[kSecReturnData as String] = true
        request[kSecMatchLimit as String] = kSecMatchLimitOne
        var result: CFTypeRef?
        let status = SecItemCopyMatching(request as CFDictionary, &result)
        if status == errSecItemNotFound { return nil }
        guard status == errSecSuccess else { throw keychainError(status) }
        guard let data = result as? Data, let value = String(data: data, encoding: .utf8) else {
            throw RuntimeError.bridge("Stored credential is corrupt")
        }
        return value
    }

    static func accounts(prefix: String) throws -> [String] {
        let scope = scopePrefix()
        return try allAccounts().compactMap { account in
            switch scope {
            case let scope?: account.hasPrefix(scope) ? String(account.dropFirst(scope.count)) : nil
            case nil: profileID(of: account) == nil ? account : nil
            }
        }.filter { $0.hasPrefix(prefix) }
    }

    static func deleteSecretChecked(for account: String) throws {
        let status = SecItemDelete(rawQuery(scoped(account), located(account)) as CFDictionary)
        guard status == errSecSuccess || status == errSecItemNotFound else { throw keychainError(status) }
        cache.withLock { $0[scoped(account)] = "" }
    }

    static func clearSecret(for account: String) {
        cache.withLock { cache in
            let status = SecItemDelete(rawQuery(scoped(account), located(account)) as CFDictionary)
            guard status == errSecSuccess || status == errSecItemNotFound else {
                Log.agent.error("Credentials.clear failed account=\(account) status=\(status)")
                return
            }
            cache[scoped(account)] = ""
            Log.agent.info("Credentials.clear account=\(account)")
        }
    }

    private static func travels(_ account: String) -> Bool {
        Device.syncsKeychain && scopePrefix() != nil && inTravelingFamily(account)
    }

    private static func inTravelingFamily(_ account: String) -> Bool {
        travelingFamilies.contains(where: account.hasPrefix)
    }

    private static func located(_ account: String) -> Copy {
        travels(account) ? .any : .device
    }

    private static func rawQuery(_ account: String, _ copy: Copy) -> [String: Any] {
        var query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account,
        ]
        switch copy {
        case .device: break
        case .cloud: query[kSecAttrSynchronizable as String] = true
        case .any: query[kSecAttrSynchronizable as String] = kSecAttrSynchronizableAny
        }
        return query
    }

    private static let deviceAccounts: Set<String> = ["remote-agent-push-key"]

    private static func scopePrefix() -> String? {
        StorageRoot.currentScope?.profileID.map { "\($0.uuidString)/" }
    }

    private static func scoped(_ account: String) -> String {
        guard !deviceAccounts.contains(account), let prefix = scopePrefix() else { return account }
        return prefix + account
    }

    private static func profileID(of account: String) -> UUID? {
        guard let slash = account.firstIndex(of: "/") else { return nil }
        return UUID(uuidString: String(account[..<slash]))
    }

    private static func allAccounts() throws -> [String] {
        try accounts(in: Device.syncsKeychain ? .any : .device)
    }

    private static func accounts(in copy: Copy) throws -> [String] {
        var request = rawQuery("", copy)
        request.removeValue(forKey: kSecAttrAccount as String)
        request[kSecMatchLimit as String] = kSecMatchLimitAll
        request[kSecReturnAttributes as String] = true
        var result: CFTypeRef?
        let status = SecItemCopyMatching(request as CFDictionary, &result)
        if status == errSecItemNotFound { return [] }
        guard status == errSecSuccess else { throw keychainError(status) }
        return Array(Set(((result as? [[String: Any]]) ?? []).compactMap { $0[kSecAttrAccount as String] as? String }))
    }

    static func addItems(_ items: [String: String], to profileID: UUID) throws -> Int {
        var kept = 0
        for (name, value) in items {
            let account = "\(profileID.uuidString)/\(name)"
            if try read(account, .cloud) ?? read(account, .device) != nil {
                kept += 1
                continue
            }
            var add = rawQuery(account, .device)
            add[kSecValueData as String] = Data(value.utf8)
            add[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
            let added = SecItemAdd(add as CFDictionary, nil)
            guard added == errSecSuccess else { throw keychainError(added) }
            guard try read(account, .device) == value else {
                throw RuntimeError.bridge("A secret entry could not be moved into Keychain")
            }
        }
        cache.withLock { $0.removeAll() }
        return kept
    }

    static func hasSyncedAccounts(of profileID: UUID) -> Bool {
        guard Device.syncsKeychain else { return false }
        return ((try? accounts(in: .cloud)) ?? []).contains { self.profileID(of: $0) == profileID }
    }

    static func syncAccounts(of profileID: UUID) throws {
        guard Device.syncsKeychain else { return }
        let prefix = "\(profileID.uuidString)/"
        let local = try accounts(in: .device).filter { $0.hasPrefix(prefix) && inTravelingFamily(String($0.dropFirst(prefix.count))) }
        for account in local {
            guard let value = try read(account, .device) else { continue }
            if try read(account, .cloud) == nil {
                var add = rawQuery(account, .cloud)
                add[kSecValueData as String] = Data(value.utf8)
                add[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlock
                let added = SecItemAdd(add as CFDictionary, nil)
                guard added == errSecSuccess else { throw keychainError(added) }
                guard try read(account, .cloud) == value else {
                    throw RuntimeError.bridge("A credential could not be saved to iCloud Keychain")
                }
            }
            let removed = SecItemDelete(rawQuery(account, .device) as CFDictionary)
            guard removed == errSecSuccess || removed == errSecItemNotFound else { throw keychainError(removed) }
        }
        cache.withLock { $0.removeAll() }
        Log.app.info("Credentials.sync profile=\(profileID) accounts=\(local.count)")
    }

    static func adoptUnscopedAccounts(into profileID: UUID) throws -> Int {
        let unscoped = try allAccounts().filter { self.profileID(of: $0) == nil && !deviceAccounts.contains($0) }
        for account in unscoped {
            var read = rawQuery(account, .device)
            read[kSecReturnData as String] = true
            read[kSecMatchLimit as String] = kSecMatchLimitOne
            var result: CFTypeRef?
            let status = SecItemCopyMatching(read as CFDictionary, &result)
            guard status == errSecSuccess, let data = result as? Data else { throw keychainError(status) }
            let destination = "\(profileID.uuidString)/\(account)"
            var add = rawQuery(destination, .device)
            add[kSecValueData as String] = data
            add[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlock
            let added = SecItemAdd(add as CFDictionary, nil)
            guard added == errSecSuccess || added == errSecDuplicateItem else { throw keychainError(added) }
            var verify = rawQuery(destination, .device)
            verify[kSecReturnData as String] = true
            verify[kSecMatchLimit as String] = kSecMatchLimitOne
            var copied: CFTypeRef?
            guard SecItemCopyMatching(verify as CFDictionary, &copied) == errSecSuccess, copied as? Data == data || added == errSecDuplicateItem else {
                throw RuntimeError.bridge("A credential could not be moved into the Profile")
            }
            let removed = SecItemDelete(rawQuery(account, .device) as CFDictionary)
            guard removed == errSecSuccess || removed == errSecItemNotFound else { throw keychainError(removed) }
        }
        cache.withLock { $0.removeAll() }
        if !unscoped.isEmpty { Log.app.info("Credentials.adopt profile=\(profileID) accounts=\(unscoped.count)") }
        return unscoped.count
    }

    static func removeAccounts(of profileID: UUID) throws {
        var removed = 0
        for copy in Device.syncsKeychain ? [Copy.device, .cloud] : [.device] {
            for account in try accounts(in: copy) where self.profileID(of: account) == profileID {
                let status = SecItemDelete(rawQuery(account, copy) as CFDictionary)
                guard status == errSecSuccess || status == errSecItemNotFound else { throw keychainError(status) }
                removed += 1
            }
        }
        cache.withLock { $0.removeAll() }
        Log.app.info("Credentials.removeProfile profile=\(profileID) accounts=\(removed)")
    }

    private static func write(_ account: String, _ key: String) -> OSStatus {
        let data: [String: Any] = [kSecValueData as String: Data(key.utf8)]
        let updated = SecItemUpdate(rawQuery(scoped(account), located(account)) as CFDictionary, data as CFDictionary)
        guard updated == errSecItemNotFound else { return updated }
        let synced = travels(account) && StorageRoot.currentScope?.profileID.map(hasSyncedAccounts(of:)) == true
        var add = rawQuery(scoped(account), synced ? .cloud : .device).merging(data) { _, new in new }
        add[kSecAttrAccessible as String] = synced || !secretFamilies.contains(where: account.hasPrefix)
            ? kSecAttrAccessibleAfterFirstUnlock : kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
        return SecItemAdd(add as CFDictionary, nil)
    }

    private static func keychainError(_ status: OSStatus) -> NSError {
        Log.app.error("Credentials.keychain failed status=\(status)")
        let message: String
        switch status {
        case errSecMissingEntitlement:
            message = "This build cannot access Keychain. Install a correctly signed build of Ox."
        case errSecInteractionNotAllowed, errSecNotAvailable:
            message = "Keychain is temporarily unavailable. Unlock your device and try again."
        default:
            message = "Keychain could not be accessed (code \(status)). Try again, or contact support if this continues."
        }
        return NSError(domain: NSOSStatusErrorDomain, code: Int(status), userInfo: [NSLocalizedDescriptionKey: message])
    }
}

nonisolated enum ManagedOAuthAccount {
    static func modelProvider(_ credentialID: String) -> String { "oauth:model-provider:\(credentialID)" }
    static func mcpService(_ endpointHash: String) -> String { "oauth:mcp-service:\(endpointHash)" }
    static func apiService(_ identityHash: String) -> String { "oauth:api-service:\(identityHash)" }
}

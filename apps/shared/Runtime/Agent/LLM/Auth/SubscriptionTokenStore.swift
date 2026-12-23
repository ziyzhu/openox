import Foundation
import Synchronization

nonisolated final class SubscriptionTokenStore<Tokens: Codable & Sendable>: @unchecked Sendable {
    struct Refresh: Sendable {
        let id: UUID
        let generation: UInt64
        let source: String
        let task: Task<Tokens, Error>
    }

    private struct State {
        var cached: Tokens?
        var loaded = false
        var generation: UInt64 = 0
        var refresh: Refresh?
        var rejected: String?
    }

    private let key: String
    private let state = Mutex(State())

    init(key: String) {
        self.key = key
    }

    func current() -> Tokens? {
        state.withLock { state in
            if let rejected = state.rejected, let raw = Credentials.secret(for: key), raw != rejected {
                state.rejected = nil
                state.loaded = false
            }
            if !state.loaded {
                state.cached = Credentials.secret(for: key).flatMap(Self.decoded)
                state.loaded = true
            }
            return state.cached
        }
    }

    func reloaded() -> Tokens? {
        state.withLock { state in
            guard state.refresh == nil, state.rejected == nil else { return state.cached }
            do {
                state.cached = try Credentials.secretChecked(for: key).flatMap(Self.decoded)
                state.loaded = true
            } catch {
                Log.network.error("SubscriptionTokenStore.reload failed account=\(key)", error: error)
            }
            return state.cached
        }
    }

    func expire(_ tokens: Tokens, from refresh: Refresh) {
        guard (try? Credentials.isSynced(key)) == true else {
            persist(tokens, expectedGeneration: refresh.generation)
            return
        }
        state.withLock { state in
            guard state.generation == refresh.generation else { return }
            state.refresh = nil
            state.generation &+= 1
            state.rejected = Credentials.secret(for: key) ?? ""
            state.cached = tokens
            state.loaded = true
        }
        Log.network.info("SubscriptionTokenStore.expire account=\(key) saved=false")
    }

    private static func decoded(_ raw: String) -> Tokens? {
        try? JSONDecoder().decode(Tokens.self, from: Data(raw.utf8))
    }

    @discardableResult
    func persist(_ tokens: Tokens?, expectedGeneration: UInt64? = nil) -> Bool {
        let result = state.withLock { state -> (Bool, Task<Tokens, Error>?) in
            if let expectedGeneration, state.generation != expectedGeneration { return (false, nil) }
            let task = state.refresh?.task
            state.refresh = nil
            state.generation &+= 1
            state.rejected = nil
            state.cached = tokens
            state.loaded = true
            store(tokens)
            return (true, task)
        }
        result.1?.cancel()
        return result.0
    }

    func beginLogin() -> UInt64 {
        let result = state.withLock { state -> (UInt64, Task<Tokens, Error>?) in
            let task = state.refresh?.task
            state.refresh = nil
            state.generation &+= 1
            return (state.generation, task)
        }
        result.1?.cancel()
        return result.0
    }

    func cancelLogin(expectedGeneration: UInt64) {
        state.withLock { state in
            guard state.generation == expectedGeneration else { return }
            state.generation &+= 1
        }
    }

    func refreshTask(
        source: String,
        operation: @escaping @Sendable () async throws -> Tokens
    ) -> Refresh {
        state.withLock { state in
            if let refresh = state.refresh,
               refresh.generation == state.generation,
               refresh.source == source {
                return refresh
            }
            state.refresh?.task.cancel()
            let refresh = Refresh(
                id: UUID(),
                generation: state.generation,
                source: source,
                task: Task { try await operation() }
            )
            state.refresh = refresh
            return refresh
        }
    }

    func install(_ tokens: Tokens, from refresh: Refresh) -> Bool {
        state.withLock { state in
            guard state.refresh?.id == refresh.id else { return false }
            state.refresh = nil
            guard state.generation == refresh.generation else { return false }
            state.generation &+= 1
            state.cached = tokens
            state.loaded = true
            store(tokens)
            return true
        }
    }

    func clear(_ refresh: Refresh) {
        state.withLock { state in
            if state.refresh?.id == refresh.id { state.refresh = nil }
        }
    }

    private func store(_ tokens: Tokens?) {
        if let tokens,
           let data = try? JSONEncoder().encode(tokens),
           let raw = String(data: data, encoding: .utf8) {
            Credentials.setSecret(raw, for: key)
        } else {
            Credentials.clearSecret(for: key)
        }
    }
}

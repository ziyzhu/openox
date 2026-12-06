import Foundation
import Synchronization

nonisolated enum SuspensionGuard {
    private struct State {
        var holders = 0
        var release: DispatchSemaphore?
    }
    private static let state = Mutex(State())

    static func enter() {
        let release: DispatchSemaphore? = state.withLock { state in
            state.holders += 1
            guard state.release == nil else { return nil }
            let semaphore = DispatchSemaphore(value: 0)
            state.release = semaphore
            return semaphore
        }
        guard let release else { return }
        ProcessInfo.processInfo.performExpiringActivity(withReason: "DurableRuntime") { expired in
            guard expired else { return release.wait() }
            let holders = state.withLock { state in
                if state.release === release { state.release = nil }
                return state.holders
            }
            if holders > 0 { Log.agent.warning("DurableRuntime.suspensionGuardExpired holders=\(holders)") }
            release.signal()
        }
    }

    static func leave() {
        let release: DispatchSemaphore? = state.withLock { state in
            state.holders -= 1
            guard state.holders == 0 else { return nil }
            defer { state.release = nil }
            return state.release
        }
        release?.signal()
    }
}

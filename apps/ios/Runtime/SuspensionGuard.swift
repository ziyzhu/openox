import Foundation
import Synchronization

nonisolated enum SuspensionGuard {
    private enum Phase {
        case idle
        case held(DispatchSemaphore)
        case expired(ContinuousClock.Instant)
        case covered
    }

    private struct State {
        var holders = 0
        var phase = Phase.idle

        var exhausted: Bool {
            guard case .expired(let expiredAt) = phase else { return false }
            return (SuspensionGuard.windDown..<SuspensionGuard.cooldown).contains(expiredAt.duration(to: .now))
        }

        mutating func claim() -> DispatchSemaphore? {
            guard holders > 0 else { return nil }
            switch phase {
            case .held, .covered: return nil
            case .expired(let expiredAt) where expiredAt.duration(to: .now) < SuspensionGuard.cooldown: return nil
            case .idle, .expired: break
            }
            let release = DispatchSemaphore(value: 0)
            phase = .held(release)
            return release
        }
    }

    private static let state = Mutex(State())
    private static let windDown = Duration.seconds(2)
    private static let cooldown = Duration.seconds(10)

    static var isExhausted: Bool { state.withLock { $0.exhausted } }

    static func enter() {
        begin(state.withLock { state in
            state.holders += 1
            return state.claim()
        })
    }

    static func leave() {
        state.withLock { state -> DispatchSemaphore? in
            state.holders -= 1
            guard state.holders == 0, case .held(let release) = state.phase else { return nil }
            state.phase = .idle
            return release
        }?.signal()
    }

    static func cover() {
        state.withLock { state -> DispatchSemaphore? in
            defer { state.phase = .covered }
            guard case .held(let release) = state.phase else { return nil }
            return release
        }?.signal()
    }

    static func uncover(expired: Bool) {
        begin(state.withLock { state in
            guard case .covered = state.phase else { return nil }
            state.phase = expired ? .expired(.now) : .idle
            return state.claim()
        })
    }

    private static func begin(_ release: DispatchSemaphore?) {
        guard let release else { return }
        ProcessInfo.processInfo.performExpiringActivity(withReason: "DurableRuntime") { expired in
            guard expired else { return release.wait() }
            let holders: Int? = state.withLock { state in
                guard case .held(let current) = state.phase, current === release else { return nil }
                state.phase = .expired(.now)
                return state.holders
            }
            if let holders { Log.agent.warning("DurableRuntime.suspensionGuardExpired holders=\(holders)") }
            release.signal()
        }
    }
}

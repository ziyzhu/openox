import os

nonisolated(nonsending) func withOnceContinuation<T>(
    _ body: (@escaping @Sendable (sending T) -> Void) -> Void
) async -> sending T {
    await withCheckedContinuation { continuation in
        let pending = OSAllocatedUnfairLock<CheckedContinuation<T, Never>?>(uncheckedState: continuation)
        body { value in pending.withLockUnchecked { state in defer { state = nil }; return state }?.resume(returning: value) }
    }
}

nonisolated(nonsending) func withOnceThrowingContinuation<T>(
    _ body: (@escaping @Sendable (sending Result<T, any Error>) -> Void) -> Void
) async throws -> sending T {
    try await withCheckedThrowingContinuation { continuation in
        let pending = OSAllocatedUnfairLock<CheckedContinuation<T, any Error>?>(uncheckedState: continuation)
        body { result in pending.withLockUnchecked { state in defer { state = nil }; return state }?.resume(with: result) }
    }
}

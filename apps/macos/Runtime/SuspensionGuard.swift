nonisolated enum SuspensionGuard {
    static var isExhausted: Bool { false }
    static func enter() {}
    static func leave() {}
}

#if targetEnvironment(simulator)
import Foundation

nonisolated enum SimEnv {
    static let servicesEndpoint = endpoint("OX_SERVICES_ENDPOINT")
    static let debugEndpoint = endpoint("OX_DEBUG_ENDPOINT")
    static let iCloudDisabled = argument("--disable-icloud")
    static let mockLLMDisabled = argument("--disable-mock-llm")
    #if DEBUG
    static let browserSitesAllowed = argument("--allow-browser-sites")
    #endif
    static let backgroundLeaseSimulated = argument("--simulate-background-lease")
    static let backgroundLeaseExpiry = (Int(ProcessInfo.processInfo.environment["OX_BACKGROUND_LEASE_EXPIRY_SECONDS"] ?? "")).map { Duration.seconds($0) }
    static let cloudOnlyFiles = values("OX_CLOUD_ONLY_ARTIFACTS")
    static let browserPageIdleSeconds = (TimeInterval(ProcessInfo.processInfo.environment["OX_BROWSER_PAGE_IDLE_SECONDS"] ?? "")).map { max(1, $0) }
    static let startupDelayMilliseconds = min(30_000, max(0,
        Int(ProcessInfo.processInfo.environment["OX_STARTUP_DELAY_MS"] ?? "") ?? 0
    ))

    private static func argument(_ value: String) -> Bool {
        let enabled = ProcessInfo.processInfo.arguments.contains(value)
        if enabled { Log.app.info("SimEnv \(value)") }
        return enabled
    }

    private static func endpoint(_ key: String) -> URL? {
        guard let raw = ProcessInfo.processInfo.environment[key] else { return nil }
        guard let value = URL(string: raw), value.scheme != nil else {
            Log.app.warning("SimEnv \(key) is invalid")
            return nil
        }
        Log.app.info("SimEnv \(key) configured")
        return value
    }

    private static func values(_ key: String) -> Set<String> {
        guard let raw = ProcessInfo.processInfo.environment[key] else { return [] }
        let values = Set(raw.split(separator: ",").map(String.init))
        if !values.isEmpty { Log.app.info("SimEnv \(key) count=\(values.count)") }
        return values
    }
}
#endif

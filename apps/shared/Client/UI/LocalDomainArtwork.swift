import SwiftUI

private struct LocalDomainArtworkKey: EnvironmentKey {
    static let defaultValue: [String: Data] = [:]
}

extension EnvironmentValues {
    var localDomainArtwork: [String: Data] {
        get { self[LocalDomainArtworkKey.self] }
        set { self[LocalDomainArtworkKey.self] = newValue }
    }
}

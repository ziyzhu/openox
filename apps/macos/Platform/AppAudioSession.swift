import Foundation
import SwiftUI

nonisolated enum AppAudioSession {
    static func activateRecording(owner: UUID) async throws {}
    static func prewarmOnce() {}
    static func deactivate(owner: UUID, reason: String) {}
    static func observeCaptureInterruptions(_ handler: @escaping @Sendable (String) -> Void) {}
}

extension View {
    func onAudioCaptureInterruption(perform action: @escaping (String) -> Void) -> some View { self }
}

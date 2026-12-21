import AVFAudio
import SwiftUI
import UIKit
import Synchronization

nonisolated enum AppAudioSession {
    private static let queue = DispatchQueue(label: "ai.openox.audio-session", qos: .userInitiated)
    private static let activeOwner = Mutex<UUID?>(nil)
    private static let recoverableCodes: Set<Int> = [
        AVAudioSession.ErrorCode.expiredSession.rawValue,
        AVAudioSession.ErrorCode.mediaServicesFailed.rawValue,
    ]

    static func activateRecording(owner: UUID) async throws {
        try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, Error>) in
            queue.async {
                continuation.resume(with: Result {
                    do {
                        try activate(owner: owner, category: .record, mode: .measurement, options: [.allowBluetoothHFP])
                    } catch let error as NSError where recoverableCodes.contains(error.code) {
                        Log.ui.error("AudioSession.activate retry owner=\(owner) code=\(error.code)", error: error)
                        try activate(owner: owner, category: .record, mode: .measurement, options: [.allowBluetoothHFP])
                    }
                })
            }
        }
    }

    private static let prewarmed = Mutex(false)

    static func prewarmOnce() {
        guard prewarmed.withLock({ value in
            defer { value = true }
            return !value
        }) else { return }
        NotificationCenter.default.addObserver(forName: AVAudioSession.mediaServicesWereResetNotification, object: nil, queue: nil) { _ in
            prewarm(reason: "mediaServicesReset")
        }
        prewarm(reason: "launch")
    }

    private static func prewarm(reason: String) {
        queue.async {
            guard AVAudioApplication.shared.recordPermission == .granted,
                  activeOwner.withLock({ $0 == nil }) else { return }
            let session = AVAudioSession.sharedInstance()
            let started = ContinuousClock.now
            do {
                try session.setCategory(.playAndRecord, mode: .default, options: [.mixWithOthers])
                try session.setActive(true)
                let activated = ContinuousClock.now
                try session.setActive(false)
                Log.ui.info("AudioSession.prewarmed reason=\(reason) activate=\(started.duration(to: activated)) deactivate=\(activated.duration(to: .now))")
            } catch {
                Log.ui.error("AudioSession.prewarm failed reason=\(reason)", error: error)
            }
        }
    }

    static func deactivate(owner: UUID, reason: String) {
        queue.async {
            guard activeOwner.withLock({ $0 == owner }) else { return }
            let started = ContinuousClock.now
            do {
                try AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
                activeOwner.withLock { $0 = nil }
                Log.ui.info("AudioSession.deactivated owner=\(owner) reason=\(reason) duration=\(started.duration(to: .now))")
            } catch {
                Log.ui.error("AudioSession.deactivate failed owner=\(owner) reason=\(reason)", error: error)
            }
        }
    }

    private static func activate(owner: UUID, category: AVAudioSession.Category, mode: AVAudioSession.Mode, options: AVAudioSession.CategoryOptions) throws {
        let session = AVAudioSession.sharedInstance()
        let started = ContinuousClock.now
        let reconfigured = session.category != category || session.mode != mode || session.categoryOptions != options
        if reconfigured {
            try session.setCategory(category, mode: mode, options: options)
        }
        if !session.allowHapticsAndSystemSoundsDuringRecording {
            try session.setAllowHapticsAndSystemSoundsDuringRecording(true)
        }
        let configured = ContinuousClock.now
        try session.setActive(true)
        activeOwner.withLock { $0 = owner }
        Log.ui.info("AudioSession.activated owner=\(owner) reconfigured=\(reconfigured) configure=\(started.duration(to: configured)) activate=\(configured.duration(to: .now))")
    }

    static func observeCaptureInterruptions(_ handler: @escaping @Sendable (String) -> Void) {
        let center = NotificationCenter.default
        center.addObserver(forName: AVAudioSession.interruptionNotification, object: nil, queue: .main) { notification in
            guard let raw = notification.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt,
                  AVAudioSession.InterruptionType(rawValue: raw) == .began else { return }
            handler("audioInterruption")
        }
        center.addObserver(forName: AVAudioSession.mediaServicesWereResetNotification, object: nil, queue: .main) { _ in
            handler("mediaServicesReset")
        }
        center.addObserver(forName: AVAudioSession.routeChangeNotification, object: nil, queue: .main) { notification in
            guard let raw = notification.userInfo?[AVAudioSessionRouteChangeReasonKey] as? UInt,
                  let reason = AVAudioSession.RouteChangeReason(rawValue: raw),
                  reason == .newDeviceAvailable || reason == .oldDeviceUnavailable else { return }
            handler("routeChange")
        }
        center.addObserver(forName: UIApplication.willResignActiveNotification, object: nil, queue: .main) { _ in
            handler("resignActive")
        }
    }
}

extension View {
    func onAudioCaptureInterruption(perform action: @escaping (String) -> Void) -> some View {
        onReceive(NotificationCenter.default.publisher(for: AVAudioSession.interruptionNotification)) { notification in
            guard let raw = notification.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt,
                  AVAudioSession.InterruptionType(rawValue: raw) == .began else { return }
            action("audioInterruption")
        }
        .onReceive(NotificationCenter.default.publisher(for: AVAudioSession.mediaServicesWereResetNotification)) { _ in
            action("mediaServicesReset")
        }
        .onReceive(NotificationCenter.default.publisher(for: AVAudioSession.routeChangeNotification)) { notification in
            guard let raw = notification.userInfo?[AVAudioSessionRouteChangeReasonKey] as? UInt,
                  let reason = AVAudioSession.RouteChangeReason(rawValue: raw),
                  reason == .oldDeviceUnavailable || reason == .newDeviceAvailable else { return }
            action(reason == .newDeviceAvailable ? "routeNewDevice" : "routeOldDeviceUnavailable")
        }
    }
}

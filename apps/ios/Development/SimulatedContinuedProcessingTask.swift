#if DEBUG && targetEnvironment(simulator)
import Foundation
import UIKit

@MainActor
final class SimulatedContinuedProcessingTask: ContinuedProcessing {
    let progress = Progress()
    var expirationHandler: (() -> Void)?
    private var backgroundTask = UIBackgroundTaskIdentifier.invalid
    private var expiry: Task<Void, Never>?

    init(expireAfter delay: Duration?) {
        backgroundTask = UIApplication.shared.beginBackgroundTask(withName: "ConversationBackground.simulated") { [weak self] in
            Log.session.info("ConversationBackground.simulated expire reason=backgroundTime")
            self?.expirationHandler?()
        }
        Log.session.info("ConversationBackground.simulated start expireAfterSeconds=\(delay?.components.seconds ?? 0)")
        guard let delay else { return }
        expiry = Task { @MainActor [weak self] in
            guard (try? await Task.sleep(for: delay)) != nil else { return }
            Log.session.info("ConversationBackground.simulated expire reason=forced")
            self?.expirationHandler?()
        }
    }

    func updateTitle(_ title: String, subtitle: String) {}

    func setTaskCompleted(success: Bool) {
        expiry?.cancel()
        Log.session.info("ConversationBackground.simulated completed success=\(success) completed=\(progress.completedUnitCount) total=\(progress.totalUnitCount)")
        endBackgroundTask()
    }

    private func endBackgroundTask() {
        guard backgroundTask != .invalid else { return }
        UIApplication.shared.endBackgroundTask(backgroundTask)
        backgroundTask = .invalid
    }
}
#endif

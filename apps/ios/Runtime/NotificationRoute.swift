import Foundation
import Observation
import UserNotifications

/// Conversation a tapped notification should open, held until the Profile can resolve it.
@MainActor
@Observable
final class NotificationRoute {
    nonisolated enum Target: Equatable, Sendable {
        case conversation(UUID)
        case remote(String)

        nonisolated static let conversationKey = "conversation"
        nonisolated static let remoteConversationKey = "remoteConversation"

        init?(userInfo: [AnyHashable: Any]) {
            if let raw = userInfo[Self.conversationKey] as? String, let id = UUID(uuidString: raw) {
                self = .conversation(id)
            } else if let remote = userInfo[Self.remoteConversationKey] as? String, !remote.isEmpty {
                self = .remote(remote)
            } else {
                return nil
            }
        }
    }

    static let shared = NotificationRoute()
    var pending: Target?

    private init() {}
}

final class NotificationResponder: NSObject, UNUserNotificationCenterDelegate {
    nonisolated func userNotificationCenter(
        _ center: UNUserNotificationCenter,
        didReceive response: UNNotificationResponse,
        withCompletionHandler completionHandler: @escaping () -> Void
    ) {
        let target = NotificationRoute.Target(userInfo: response.notification.request.content.userInfo)
        let identifier = response.notification.request.identifier
        completionHandler()
        Task { @MainActor in
            Log.ui.info("Notification.opened id=\(identifier) routed=\(target != nil)")
            guard let target else { return }
            NotificationRoute.shared.pending = target
        }
    }
}

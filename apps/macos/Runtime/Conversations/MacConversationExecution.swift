import Foundation
import QuartzCore

@MainActor
struct MacConversationExecution: ConversationExecution {
    var backgroundLease: any ConversationBackgroundLease { MacConversationBackgroundLease.shared }

    func protectPersistence(_ operation: @escaping @MainActor () async -> Void) {
        Task { await operation() }
    }

    func frameDriver(handler: @escaping @MainActor (CFTimeInterval) -> Void) -> any StreamFrameDriving {
        MacStreamFrameDriver(handler: handler)
    }
}

@MainActor
struct MacConversationFeedback: ConversationFeedback {
    var isBackground: Bool { false }

    func notifyAttention(conversationID: UUID, identifier: String, title: String, body: String, isCurrent: @escaping @MainActor () -> Bool) async throws -> Bool {
        false
    }

    func dismissAttention(identifier: String) {}

    func showInApp(conversationID: UUID, title: String, body: String) {
        NotificationCenter.default.post(
            name: .conversationInAppNotification,
            object: conversationID,
            userInfo: ["title": title, "body": body]
        )
    }

    func notifyCompletion(id: UUID, title: String, body: String) {
        Log.session.info("Conversation.notify skipped id=\(id) reason=headless")
    }
}

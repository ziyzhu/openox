import Foundation
import QuartzCore
import SwiftUI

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
    let visibility: MacWindowVisibility

    var isBackground: Bool { visibility.phase != .active }

    func notifyAttention(conversationID: UUID, identifier: String, title: String, body: String, isCurrent: @escaping @MainActor () -> Bool) async throws -> Bool {
        try await NotificationProvider.shared.deliverIfAuthorized(
            identifier: identifier, title: title, body: body, conversationID: conversationID, isCurrent: isCurrent
        )
    }

    func dismissAttention(identifier: String) {
        NotificationProvider.shared.dismiss(identifier: identifier)
    }

    func showInApp(conversationID: UUID, title: String, body: String) {
        NotificationCenter.default.post(
            name: .conversationInAppNotification,
            object: conversationID,
            userInfo: ["title": title, "body": body]
        )
    }

    func notifyCompletion(id: UUID, title: String, body: String) {
        guard isBackground else {
            showInApp(conversationID: id, title: title, body: body)
            return
        }
        Task {
            do {
                let delivered = try await NotificationProvider.shared.deliverIfAuthorized(
                    identifier: "conversation.\(id.uuidString)", title: title, body: body, conversationID: id
                )
                Log.session.info("Conversation.notify id=\(id) delivered=\(delivered)")
            } catch {
                Log.session.error("Conversation.notify failed id=\(id)", error: error)
            }
        }
    }
}

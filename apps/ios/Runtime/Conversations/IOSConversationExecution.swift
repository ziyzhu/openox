import Foundation
import UIKit
import QuartzCore

@MainActor
struct IOSConversationExecution: ConversationExecution {
    var foregroundExecutionAvailable: Bool { UIApplication.shared.applicationState == .active }

    var backgroundLease: any ConversationBackgroundLease { IOSConversationBackgroundLease.shared }

    func protectPersistence(_ operation: @escaping @MainActor () async -> Void) {
        let task = UIApplication.shared.beginBackgroundTask(withName: "ConversationManager.flushAll", expirationHandler: nil)
        Task {
            defer { if task != .invalid { UIApplication.shared.endBackgroundTask(task) } }
            await operation()
        }
    }

    func frameDriver(handler: @escaping @MainActor (CFTimeInterval) -> Void) -> any StreamFrameDriving {
        IOSStreamFrameDriver(handler: handler)
    }
}

@MainActor
struct IOSConversationFeedback: ConversationFeedback {
    static let inAppNotification = Notification.Name("Conversation.inAppNotification")

    var isBackground: Bool { UIApplication.shared.applicationState == .background }

    func notifyAttention(conversationID: UUID, identifier: String, title: String, body: String, isCurrent: @escaping @MainActor () -> Bool) async throws -> Bool {
        try await withBackgroundTime("Conversation.notifyAttention") {
            try await NotificationProvider.shared.deliverIfAuthorized(
                identifier: identifier, title: title, body: body, conversationID: conversationID, isCurrent: isCurrent
            )
        }
    }

    func dismissAttention(identifier: String) {
        NotificationProvider.shared.dismiss(identifier: identifier)
    }

    func showInApp(conversationID: UUID, title: String, body: String) {
        NotificationCenter.default.post(
            name: Self.inAppNotification,
            object: conversationID,
            userInfo: ["title": title, "body": body]
        )
        Log.session.info("Conversation.notify inApp id=\(conversationID)")
    }

    func startedConversation(firstSubmissionID: UUID) {
        ConversationReview.recordStart(firstSubmissionID: firstSubmissionID)
    }

    func notifyCompletion(id: UUID, title: String, body: String) {
        guard UIApplication.shared.applicationState != .active else {
            showInApp(conversationID: id, title: title, body: body)
            return
        }
        let conversationId = id.uuidString
        Task {
            await withBackgroundTime("Conversation.notifyCompletion") {
                do {
                    let delivered = try await NotificationProvider.shared.deliverIfAuthorized(
                        identifier: "conversation.\(conversationId)", title: title, body: body, conversationID: id
                    )
                    if delivered {
                        Log.session.info("Conversation.notify posted id=\(conversationId) bodyChars=\(body.count)")
                    } else {
                        Log.session.info("Conversation.notify skipped id=\(conversationId) reason=notAuthorized")
                    }
                } catch {
                    Log.session.error("Conversation.notify add failed id=\(conversationId) err=\(error.localizedDescription)")
                }
            }
        }
    }

    private func withBackgroundTime<T>(_ name: String, _ operation: () async throws -> T) async rethrows -> T {
        let task = UIApplication.shared.beginBackgroundTask(withName: name, expirationHandler: nil)
        defer { if task != .invalid { UIApplication.shared.endBackgroundTask(task) } }
        return try await operation()
    }
}

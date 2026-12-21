import Foundation
import QuartzCore

enum ConversationAttention: String {
    case inputNeeded
    case permissionNeeded
    case loginNeeded
    case verificationNeeded
    case paymentNeeded

    var body: String {
        switch self {
        case .inputNeeded: String(localized: "Input needed")
        case .permissionNeeded: String(localized: "Permission needed")
        case .loginNeeded: String(localized: "Login needed")
        case .verificationNeeded: String(localized: "Verification needed")
        case .paymentNeeded: String(localized: "Payment needed")
        }
    }
}

@MainActor
protocol ConversationBackgroundLease: AnyObject {
    var isHeld: Bool { get }
    func join(runID: RunID, conversationID: UUID, title: @escaping @MainActor () -> String, onExpiration: @escaping @MainActor () -> Bool)
    func advance(runID: RunID)
    func pause(runID: RunID)
    func leave(runID: RunID)
}

@MainActor
protocol ConversationExecution {
    var foregroundExecutionAvailable: Bool { get }
    var backgroundLease: any ConversationBackgroundLease { get }
    func protectPersistence(_ operation: @escaping @MainActor () async -> Void)
    func frameDriver(handler: @escaping @MainActor (CFTimeInterval) -> Void) -> any StreamFrameDriving
}

extension ConversationExecution {
    var foregroundExecutionAvailable: Bool { true }
}

@MainActor
protocol ConversationFeedback {
    var isBackground: Bool { get }
    func notifyAttention(conversationID: UUID, identifier: String, title: String, body: String, isCurrent: @escaping @MainActor () -> Bool) async throws -> Bool
    func dismissAttention(identifier: String)
    func showInApp(conversationID: UUID, title: String, body: String)
    func startedConversation(firstSubmissionID: UUID)
    func notifyCompletion(id: UUID, title: String, body: String)
}

extension ConversationFeedback {
    func startedConversation(firstSubmissionID: UUID) {}
}

extension Notification.Name {
    static let conversationInAppNotification = Notification.Name("Conversation.inAppNotification")
}

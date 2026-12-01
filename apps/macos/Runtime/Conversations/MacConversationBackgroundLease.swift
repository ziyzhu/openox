import Foundation

@MainActor
final class MacConversationBackgroundLease: ConversationBackgroundLease {
    static let shared = MacConversationBackgroundLease()

    var isHeld: Bool { false }

    func join(runID: RunID, conversationID: UUID, title: @escaping @MainActor () -> String, onExpiration: @escaping @MainActor () -> Bool) {
        Log.session.info("ConversationBackground.join conversation=\(conversationID) run=\(runID.rawValue) mode=process")
    }

    func advance(runID: RunID) {}

    func pause(runID: RunID) {
        Log.session.info("ConversationBackground.pause run=\(runID.rawValue) mode=process")
    }

    func leave(runID: RunID) {
        Log.session.info("ConversationBackground.leave run=\(runID.rawValue) mode=process")
    }
}

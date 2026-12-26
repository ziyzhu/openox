import Foundation

enum ClientCommand: String {
    case newConversation
    case toggleSidebar
    case openSettings
    case searchConversations

    static let notification = Notification.Name("ai.openox.clientCommand")

    init?(_ notification: Notification) {
        guard let raw = notification.object as? String else { return nil }
        self.init(rawValue: raw)
    }

    @MainActor
    func post() {
        Log.ui.info("ClientCommand.post command=\(rawValue)")
        NotificationCenter.default.post(name: Self.notification, object: rawValue)
    }
}

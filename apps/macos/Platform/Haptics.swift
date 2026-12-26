import Foundation

enum Haptics {
    enum Event: String {
        case conversationOpened
        case copy
        case fileSaveFailed
        case fileSaved
        case modelSelected
        case requestAnswered
        case send
        case serviceAttached
        case sidebarSettled
        case speechActionChanged
        case speechCancelled
        case speechFailed
        case speechStarted
        case speechStopped
        case stop
    }

    static func prepareImpact() {}
    static func impact(_ event: Event) {}
    static func selection(_ event: Event) {}
    static func success(_ event: Event) {}
    static func error(_ event: Event) {}
}

import SwiftUI

enum ConversationSendHandoff: Equatable {
    static let rise = Spring(duration: 0.25, bounce: 0)
    static let reveal = Theme.Animation.press
    static let revealStartOpacity = 0.2
    static let deadline = Duration.seconds(2)

    enum Start: String {
        case composer
        case history
        case opening
    }

    struct Capture: Equatable {
        let submissionID: UUID
        let origin: CGPoint
        let start: Start
        var frame = CGRect.null
    }

    case idle
    case waitingForAnchor(Capture)
    case positioned(Capture, offset: CGFloat, anchorTop: CGFloat)
    case animating(UUID)

    var submissionID: UUID? {
        switch self {
        case .idle: nil
        case .waitingForAnchor(let capture), .positioned(let capture, _, _): capture.submissionID
        case .animating(let id): id
        }
    }

    var label: String {
        switch self {
        case .idle: "idle"
        case .waitingForAnchor: "waitingForAnchor"
        case .positioned: "positioned"
        case .animating: "animating"
        }
    }

    mutating func measure(frame: CGRect, submissionID: UUID) {
        guard case .waitingForAnchor(var capture) = self,
              capture.submissionID == submissionID else { return }
        capture.frame = frame
        self = .waitingForAnchor(capture)
    }
}

import SwiftUI

@Observable
final class ConversationViewportLayout {
    static let responseComposerSpacing: CGFloat = 36

    var composerHeight: CGFloat = 0
    var contentFloorHeight: CGFloat = 0
    var anchorFloor: CGFloat = 0
    @ObservationIgnored var transcriptTail: CGFloat = 0
    @ObservationIgnored var historyTop: CGFloat = 0
    @ObservationIgnored var historyHeight: CGFloat = 0
    @ObservationIgnored var anchorContentHeight: CGFloat = 0
    @ObservationIgnored private var restingFloorHeight: CGFloat = 0
    @ObservationIgnored private var heldContentHeight: CGFloat = 0

    func measureComposerHeight(_ height: CGFloat) -> Bool {
        guard abs(composerHeight - height) > 0.5 else { return false }
        composerHeight = height
        return true
    }

    func measureViewport(_ height: CGFloat, bottomMargin: CGFloat, focused: Bool) {
        contentFloorHeight = max(0, height - bottomMargin)
        guard !focused else { return }
        restingFloorHeight = contentFloorHeight
        anchorFloor = max(restingFloorHeight, heldContentHeight)
    }

    func holdAnchorFloor(_ height: CGFloat) -> Bool {
        guard height > anchorFloor + 0.5 else { return false }
        heldContentHeight = height
        anchorFloor = height
        return true
    }

    func releaseAnchorFloor() -> CGFloat? {
        heldContentHeight = 0
        let released = anchorFloor - restingFloorHeight
        guard released > 0.5 else { return nil }
        anchorFloor = restingFloorHeight
        return released
    }

    var anchorSlack: CGFloat {
        max(0, anchorFloor - anchorContentHeight)
    }
}

struct ViewportFloorFrame: ViewModifier {
    let layout: ConversationViewportLayout
    var includesAnchorFloor = false

    func body(content: Content) -> some View {
        content.frame(
            minHeight: includesAnchorFloor ? max(layout.anchorFloor, layout.contentFloorHeight) : layout.contentFloorHeight,
            alignment: .top
        )
    }
}

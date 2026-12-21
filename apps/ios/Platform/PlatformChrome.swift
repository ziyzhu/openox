import SwiftUI

enum PlatformChrome {
    static let minimumTarget: CGFloat = 44
    static let iconButtonSize: CGFloat = 44
    static let sidebarSearchPlacement = SearchFieldPlacement.toolbar
    static let supportsVoiceInput = true
    static let highlightsPointer = false

    static func headerIconSize(_ size: CGFloat) -> CGFloat { size }
    static let composerRestingOffset: CGFloat = Theme.Spacing.md
    static let deviceSymbol = "iphone"
    static let restingBarFraction: CGFloat = 0.84
    static let composerBottomInset: CGFloat = 8
    static let sidebarInset: CGFloat = 16
    static let rowRadius: CGFloat = 12
    static let settingsRadius: CGFloat = 24
    static let settingsRowInset: CGFloat = 14
    static let settingsHorizontalInset: CGFloat = 20
    static let sidebarRowSpacing: CGFloat = 16

    static func composerInset(isResting: Bool) -> CGFloat { isResting ? 8 : 12 }
    static let textEditorVerticalInset: CGFloat = 9
    static let textEditorOpticalOffset: CGFloat = 1
    static let textEditorMinimumHeight: CGFloat = 40
    static let transcriptBodySize: CGFloat? = nil
    static let transcriptLineSpacing: CGFloat = 1
    static let userBubbleGutter: CGFloat = 40
    static let revealsMessageActionsOnHover = false
    static let showsTranscriptScroller = false
    static let hoverFade: Double = 0
    static let composerAlignsToColumn = false
    static let keepsComposerFocusAfterSend = false
    static let reassertsOpeningScroll = false

    static func showsTranscript(in phase: ScenePhase) -> Bool { phase == .active }
}

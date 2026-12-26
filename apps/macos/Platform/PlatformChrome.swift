import SwiftUI

enum PlatformChrome {
    static let minimumTarget: CGFloat = 28
    static let iconButtonSize: CGFloat = 30
    static let sidebarSearchPlacement = SearchFieldPlacement.sidebar
    static let supportsVoiceInput = false
    static let highlightsPointer = true

    static func headerIconSize(_ size: CGFloat) -> CGFloat { 22 }
    static let composerRestingOffset: CGFloat = 0
    static let deviceSymbol = "laptopcomputer"
    static let restingBarFraction: CGFloat = 1
    static let composerBottomInset: CGFloat = 16
    static let sidebarInset: CGFloat = 18
    static let rowRadius: CGFloat = 8
    static let settingsRadius: CGFloat = 12
    static let settingsRowInset: CGFloat = 10
    static let settingsHorizontalInset: CGFloat = 16
    static let sidebarRowSpacing: CGFloat = 4

    static func composerInset(isResting: Bool) -> CGFloat { 16 }
    static let textEditorVerticalInset: CGFloat = -3
    static let textEditorOpticalOffset: CGFloat = 0
    static let textEditorMinimumHeight: CGFloat = 16
    static let transcriptBodySize: CGFloat? = 14
    static let transcriptLineSpacing: CGFloat = 4
    static let userBubbleGutter: CGFloat = Theme.ContainerWidth.readable * 0.15
    static let revealsMessageActionsOnHover = true
    static let showsTranscriptScroller = true
    static let hoverFade: Double = 0.06
    static let composerAlignsToColumn = true
    static let keepsComposerFocusAfterSend = true
    static let reassertsOpeningScroll = true

    static func showsTranscript(in phase: ScenePhase) -> Bool { phase != .background }
}

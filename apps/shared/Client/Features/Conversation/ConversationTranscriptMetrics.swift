import CoreGraphics

enum ConversationTranscriptMetrics {
    static let blockSpacing: CGFloat = 20
    static let responseFooterSpacing: CGFloat = 12
    static let thinkingRowHeight: CGFloat = 22
    static let columnInset: CGFloat = 12
    static let rowInset: CGFloat = 4
    static let composerInset = PlatformChrome.composerAlignsToColumn ? columnInset + rowInset : nil as CGFloat?
}

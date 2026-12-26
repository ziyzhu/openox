import SwiftUI

extension NSAttributedString.Key {
    static let markdownListMarker = NSAttributedString.Key("ai.oxcraft.markdownListMarker")
}

private struct SelectableTextSelectionDismissModifier: ViewModifier {
    let onDismiss: () -> Void

    func body(content: Content) -> some View {
        content.simultaneousGesture(
            TapGesture()
                .onEnded {
                    guard SelectableTextSelection.dismiss() else { return }
                    onDismiss()
                }
        )
    }
}

extension View {
    func dismissesSelectableTextSelection(perform onDismiss: @escaping () -> Void) -> some View {
        modifier(SelectableTextSelectionDismissModifier(onDismiss: onDismiss))
    }
}

struct SelectableText: View {
    let attributed: NSAttributedString
    let streaming: Streaming?
    var fade: Fade?

    struct StreamingPlain {
        let source: String
        let resetKey: Int
        let font: PlatformFont
        let color: PlatformColor
        let lineSpacing: CGFloat
    }

    struct StreamingAttributed {
        let value: NSAttributedString
        let resetKey: Int
    }

    enum Streaming {
        case plain(StreamingPlain)
        case attributed(StreamingAttributed)
    }

    struct Fade {
        let color: PlatformColor?
        let arrivals: [StreamingFadeText.Arrival]
        let now: CFTimeInterval

        var live: ArraySlice<StreamingFadeText.Arrival> {
            arrivals.drop { now - $0.timestamp >= Theme.Animation.streamFade }
        }
    }

    init(_ attributed: NSAttributedString, fade: Fade? = nil) {
        self.attributed = attributed
        streaming = nil
        self.fade = fade
    }

    init(plain text: String, font: PlatformFont, color: PlatformColor, lineSpacing: CGFloat = 0) {
        self.attributed = NSAttributedString(
            string: text,
            attributes: SelectableText.baseAttributes(font: font, color: color, lineSpacing: lineSpacing)
        )
        streaming = nil
    }

    init(
        streamingPlain text: String,
        resetKey: Int,
        font: PlatformFont,
        color: PlatformColor,
        lineSpacing: CGFloat = 0,
        fade: Fade? = nil
    ) {
        attributed = NSAttributedString()
        streaming = .plain(StreamingPlain(
            source: text,
            resetKey: resetKey,
            font: font,
            color: color,
            lineSpacing: lineSpacing
        ))
        self.fade = fade
    }

    init(
        streamingAttributed value: NSAttributedString,
        resetKey: Int,
        fade: Fade? = nil
    ) {
        attributed = value
        streaming = .attributed(StreamingAttributed(value: value, resetKey: resetKey))
        self.fade = fade
    }

    init(markdown source: String, font: PlatformFont, color: PlatformColor, lineSpacing: CGFloat = 0) {
        self.attributed = SelectableText.renderMarkdown(source, font: font, color: color, lineSpacing: lineSpacing)
        streaming = nil
    }

    init(code source: String, language: String?) {
        let font = PlatformFont.monospacedSystemFont(
            ofSize: PlatformFont.platformPreferred(.footnote).pointSize,
            weight: .regular
        )
        attributed = SyntaxHighlighter.selectable(source, language: language, font: font)
        streaming = nil
    }

    var body: some View {
        SelectableTextRepresentable(text: self)
    }

    static func headingFont(level: Int) -> PlatformFont {
        let style: PlatformFont.TextStyle = level <= 1 ? .title3 : (level == 2 ? .headline : .body)
        guard level <= 2, PlatformChrome.transcriptBodySize == nil else { return level <= 2 ? PlatformFont.systemFont(ofSize: MarkdownText.bodyFont.pointSize + (level <= 1 ? 4 : 1)).bold : MarkdownText.bodyFont.bold }
        return PlatformFont.platformPreferred(style).bold
    }

    static func baseAttributes(font: PlatformFont, color: PlatformColor, lineSpacing: CGFloat)
        -> [NSAttributedString.Key: Any] {
        let paragraph = NSMutableParagraphStyle()
        paragraph.lineSpacing = lineSpacing
        paragraph.lineBreakStrategy = []
        return [.font: font, .foregroundColor: color, .paragraphStyle: paragraph]
    }

    private static let cache: NSCache<NSString, NSAttributedString> = {
        let c = NSCache<NSString, NSAttributedString>()
        c.countLimit = 512
        c.totalCostLimit = TextRenderCachePolicy.attributedLimit
        return c
    }()

    private final class ParsedMarkdown {
        let attributed: AttributedString?

        init(_ source: String) {
            attributed = try? AttributedString(
                markdown: source,
                options: .init(interpretedSyntax: .inlineOnlyPreservingWhitespace)
            )
        }
    }

    private static let parsedMarkdownCache: NSCache<NSString, ParsedMarkdown> = {
        let cache = NSCache<NSString, ParsedMarkdown>()
        cache.countLimit = 512
        cache.totalCostLimit = TextRenderCachePolicy.parsedLimit
        return cache
    }()

    private static func colorKey(_ c: PlatformColor) -> String {
        c.platformRGBAKey
    }

    static func styleKey(font: PlatformFont, color: PlatformColor, lineSpacing: CGFloat) -> String {
        "\(font.pointSize)|\(font.fontName)|\(lineSpacing)|\(colorKey(color))"
    }

    private struct StreamCacheEntry {
        let style: String
        let key: NSString
        let sourceByteCount: Int
    }

    private static var lastStreamEntry: StreamCacheEntry?

    static func attributedMarkdown(_ source: String, font: PlatformFont, color: PlatformColor, lineSpacing: CGFloat)
        -> NSAttributedString {
        renderMarkdown(source, font: font, color: color, lineSpacing: lineSpacing)
    }

    static func inlineMarkdown(_ source: String) -> AttributedString? {
        parsedMarkdown(source).attributed
    }

    static func attributedMarkdownProse(_ blocks: [MarkdownBlock], color: PlatformColor) -> NSAttributedString {
        let key = TextRenderCachePolicy.key("\(colorKey(color))|\(String(describing: blocks))")
        if let hit = proseCache.object(forKey: key) { return hit }
        let result = NSMutableAttributedString()
        for index in blocks.indices {
            appendProse(blocks, at: index, color: color, isStreaming: false, to: result)
        }
        let rendered = NSAttributedString(attributedString: result)
        let cost = TextRenderCachePolicy.attributedCost(utf16Count: rendered.length)
        if cost <= proseCache.totalCostLimit {
            proseCache.setObject(rendered, forKey: key, cost: cost)
        }
        return rendered
    }

    final class StreamingProse {
        private var color: PlatformColor?
        private var blocks: [MarkdownBlock] = []
        private var ends: [Int] = []
        private let result = NSMutableAttributedString()

        func render(_ next: [MarkdownBlock], color: PlatformColor) -> NSAttributedString {
            if self.color?.isEqual(color) != true {
                self.color = color
                blocks = []
                ends = []
            }
            let kept = zip(blocks, next).prefix { $0 == $1 }.count
            let end = kept > 0 ? ends[kept - 1] : 0
            result.deleteCharacters(in: NSRange(location: end, length: result.length - end))
            blocks = next
            ends.removeSubrange(kept...)
            for index in next.indices.dropFirst(kept) {
                SelectableText.appendProse(next, at: index, color: color, isStreaming: true, to: result)
                ends.append(result.length)
            }
            return NSAttributedString(attributedString: result)
        }
    }

    private static func appendProse(
        _ blocks: [MarkdownBlock],
        at index: Int,
        color: PlatformColor,
        isStreaming: Bool,
        to result: NSMutableAttributedString
    ) {
        let block = blocks[index]
        let gap = index > 0
            ? MarkdownText.spacing(before: block, after: blocks[index - 1]) + MarkdownText.headingInset(block)
            : 0
        let text = { (source: String) in isStreaming ? StreamingMarkdownText.balanced(source) : source }
        switch block {
        case .paragraph(let source):
            let rendered = renderMarkdown(text(source), font: MarkdownText.bodyFont, color: color, lineSpacing: PlatformChrome.transcriptLineSpacing)
            appendParagraph(rendered, gap: gap, to: result) { $0.lineSpacing = PlatformChrome.transcriptLineSpacing }
        case .heading(let level, let source):
            let rendered = renderMarkdown(text(source), font: headingFont(level: level), color: color, lineSpacing: 2)
            appendParagraph(rendered, gap: gap, to: result) { $0.lineSpacing = 2 }
        case .lists(let lists):
            appendLists(lists, depth: 0, gap: gap, color: color, text: text, to: result)
        case .code, .quote, .table, .rule, .embed:
            break
        }
    }

    private static func appendLists(
        _ lists: [MarkdownList],
        depth: Int,
        gap: CGFloat,
        color: PlatformColor,
        text: (String) -> String,
        to result: NSMutableAttributedString
    ) {
        let itemSpacing: CGFloat = 3
        var gap = gap
        for list in lists {
            let indent = CGFloat(depth) * Theme.Spacing.lg
            let markerWidth = listMarkerWidth(list)
            let markerOverhang = listMarkerOverhang(list.kind)
            for (index, item) in list.items.enumerated() {
                let line = NSMutableAttributedString(attributedString: listMarker(list.kind, number: list.start + index, depth: depth, color: color))
                line.append(renderMarkdown(text(item.text), font: MarkdownText.bodyFont, color: color, lineSpacing: 2))
                appendParagraph(line, gap: gap + markerOverhang, to: result) { style in
                    style.lineSpacing = 2
                    style.firstLineHeadIndent = indent
                    style.headIndent = indent + markerWidth + Theme.Spacing.sm
                    style.tabStops = [
                        NSTextTab(textAlignment: .right, location: indent + markerWidth),
                        NSTextTab(textAlignment: .left, location: indent + markerWidth + Theme.Spacing.sm),
                    ]
                }
                gap = itemSpacing
                appendLists(item.children, depth: depth + 1, gap: itemSpacing, color: color, text: text, to: result)
            }
        }
    }

    private static func appendParagraph(
        _ paragraph: NSAttributedString,
        gap: CGFloat,
        to result: NSMutableAttributedString,
        configure: (NSMutableParagraphStyle) -> Void
    ) {
        let style = NSMutableParagraphStyle()
        style.lineBreakStrategy = []
        configure(style)
        if result.length > 0 {
            let previous = result.attribute(.paragraphStyle, at: result.length - 1, effectiveRange: nil) as? NSParagraphStyle
            style.paragraphSpacingBefore = max(0, gap - style.lineSpacing)
            result.append(NSAttributedString(string: "\n", attributes: [
                .font: MarkdownText.bodyFont,
                .paragraphStyle: previous ?? style,
            ]))
        }
        let styled = NSMutableAttributedString(attributedString: paragraph)
        styled.addAttribute(.paragraphStyle, value: style, range: NSRange(location: 0, length: styled.length))
        result.append(styled)
    }

    private static let bulletFont = PlatformFont.monospacedDigitSystemFont(
        ofSize: MarkdownText.bodyFont.pointSize * 1.35, weight: .regular
    )
    private static let orderedMarkerFont = PlatformFont.monospacedDigitSystemFont(
        ofSize: MarkdownText.bodyFont.pointSize, weight: .regular
    )

    static func proseTopInset(_ block: MarkdownBlock) -> CGFloat {
        guard case .lists(let lists) = block else { return MarkdownText.headingInset(block) }
        return lists.first.map { listMarkerOverhang($0.kind) } ?? 0
    }

    private static func listMarkerOverhang(_ kind: MarkdownListKind) -> CGFloat {
        kind == .bullets ? bulletFont.ascender - MarkdownText.bodyFont.ascender : 0
    }

    private static func listMarkerWidth(_ list: MarkdownList) -> CGFloat {
        let widest = String(repeating: "9", count: max(2, String(list.start + list.items.count - 1).count))
        let (marker, font) = list.kind == .ordered ? (widest + ".", orderedMarkerFont) : ("•", bulletFont)
        return ceil((marker as NSString).size(withAttributes: [.font: font]).width)
    }

    private static var bullets: [String: NSTextAttachment] = [:]

    private static func bullet(color: PlatformColor) -> NSTextAttachment {
        let key = colorKey(color)
        if let cached = bullets[key] { return cached }
        let inkTop = CTLineGetImageBounds(
            CTLineCreateWithAttributedString(NSAttributedString(string: "•", attributes: [.font: bulletFont])), nil
        ).maxY
        let size = CGSize(width: ("•" as NSString).size(withAttributes: [.font: bulletFont]).width, height: ceil(inkTop))
        let glyph = NSAttributedString(string: "•", attributes: [
            .font: bulletFont,
            .foregroundColor: color,
        ])
        let attachment = NSTextAttachment()
        attachment.image = PlatformImage.platformRender(size: size) {
            glyph.draw(at: CGPoint(x: 0, y: size.height - bulletFont.ascender))
        }
        attachment.bounds = CGRect(origin: .zero, size: size)
        bullets[key] = attachment
        return attachment
    }

    private static func listMarker(_ kind: MarkdownListKind, number: Int, depth: Int, color: PlatformColor) -> NSAttributedString {
        let copied = String(repeating: "  ", count: depth) + (kind == .ordered ? "\(number). " : "• ")
        let attributes: [NSAttributedString.Key: Any] = [
            .font: MarkdownText.bodyFont,
            .foregroundColor: color,
            .markdownListMarker: copied,
        ]
        let marker = NSMutableAttributedString(string: "\t", attributes: attributes)
        switch kind {
        case .bullets:
            let bullet = NSMutableAttributedString(attachment: bullet(color: color))
            bullet.addAttributes(attributes, range: NSRange(location: 0, length: bullet.length))
            marker.append(bullet)
        case .ordered:
            marker.append(NSAttributedString(
                string: "\(number).",
                attributes: attributes.merging([.font: orderedMarkerFont]) { $1 }
            ))
        }
        marker.append(NSAttributedString(string: "\t", attributes: attributes))
        return marker
    }

    private static let proseCache: NSCache<NSString, NSAttributedString> = {
        let cache = NSCache<NSString, NSAttributedString>()
        cache.countLimit = 256
        cache.totalCostLimit = TextRenderCachePolicy.attributedLimit
        return cache
    }()

    private static func renderMarkdown(_ source: String, font: PlatformFont, color: PlatformColor, lineSpacing: CGFloat)
        -> NSAttributedString {
        let style = styleKey(font: font, color: color, lineSpacing: lineSpacing)
        let key = TextRenderCachePolicy.key("\(style)|\(source)")
        if let hit = cache.object(forKey: key) { return hit }
        let rendered = buildMarkdown(source, font: font, color: color, lineSpacing: lineSpacing)
        if let last = lastStreamEntry,
           last.style == style,
           source.utf8.count > last.sourceByteCount {
            let prefix = String(decoding: source.utf8.prefix(last.sourceByteCount), as: UTF8.self)
            if TextRenderCachePolicy.key("\(style)|\(prefix)").isEqual(last.key) {
                cache.removeObject(forKey: last.key)
            }
        }
        let cost = TextRenderCachePolicy.attributedCost(utf16Count: rendered.length)
        if cost <= cache.totalCostLimit {
            cache.setObject(rendered, forKey: key, cost: cost)
            lastStreamEntry = StreamCacheEntry(style: style, key: key, sourceByteCount: source.utf8.count)
        } else {
            lastStreamEntry = nil
        }
        return rendered
    }

    private static func buildMarkdown(_ source: String, font: PlatformFont, color: PlatformColor, lineSpacing: CGFloat)
        -> NSAttributedString {
        let base = baseAttributes(font: font, color: color, lineSpacing: lineSpacing)
        guard let parsed = inlineMarkdown(source) else {
            return NSAttributedString(string: source, attributes: base)
        }
        let result = NSMutableAttributedString()
        for run in parsed.runs {
            var attributes = base
            if let intent = run.inlinePresentationIntent {
                if intent.contains(.stronglyEmphasized) { attributes[.font] = font.bold }
                if intent.contains(.code) {
                    attributes[.foregroundColor] = Theme.Colors.conversationInlineCode.platformColor
                }
            }
            if let link = run.link { attributes[.link] = link }
            result.append(NSAttributedString(string: String(parsed[run.range].characters), attributes: attributes))
        }
        return result
    }

    private static func parsedMarkdown(_ source: String) -> ParsedMarkdown {
        let key = TextRenderCachePolicy.key(source)
        if let cached = parsedMarkdownCache.object(forKey: key) { return cached }
        let parsed = ParsedMarkdown(source)
        let cost = TextRenderCachePolicy.parsedCost(sourceByteCount: source.utf8.count)
        if cost <= parsedMarkdownCache.totalCostLimit {
            parsedMarkdownCache.setObject(parsed, forKey: key, cost: cost)
        }
        return parsed
    }
}

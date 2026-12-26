import SwiftUI
import UIKit

enum SelectableTextSelection {
    static var isActive: Bool {
        SelectableTextView.visibleSelection != nil
    }

    static func dismiss() -> Bool {
        guard let view = SelectableTextView.visibleSelection else { return false }
        view.dismissSelection()
        return true
    }
}

private final class SelectableTextView: UITextView {
    fileprivate static weak var activeSelection: SelectableTextView?

    fileprivate static var visibleSelection: SelectableTextView? {
        guard let view = activeSelection, view.selectedRange.length > 0 else { return nil }
        guard view.window != nil, view.isFirstResponder else {
            Log.ui.info("SelectableText.staleSelection chars=\(view.selectedRange.length) attached=\(view.window != nil) focused=\(view.isFirstResponder)")
            activeSelection = nil
            return nil
        }
        return view
    }

    func dismissSelection() {
        let range = selectedRange
        guard range.location != NSNotFound, range.length > 0 else { return }
        selectedRange = NSRange(location: range.location, length: 0)
        resignFirstResponder()
        Log.ui.info("SelectableText.dismissSelection chars=\(range.length)")
    }

    override func copy(_ sender: Any?) {
        let selection = attributedText.attributedSubstring(from: selectedRange)
        let whole = NSRange(location: 0, length: selection.length)
        let copied = NSMutableString(string: selection.string)
        var markers = 0
        selection.enumerateAttribute(.markdownListMarker, in: whole, options: .reverse) { value, range, _ in
            guard let marker = value as? String else { return }
            copied.replaceCharacters(in: range, with: marker)
            markers += 1
        }
        guard markers > 0 else { return super.copy(sender) }
        UIPasteboard.general.string = copied as String
        Log.ui.info("SelectableText.copy chars=\(copied.length) listMarkers=\(markers)")
    }
}

struct SelectableTextRepresentable: UIViewRepresentable {
    let text: SelectableText
    @Environment(ServiceManager.self) private var serviceManager
    @Environment(\.conversationLinkHandler) private var conversationLinkHandler

    func makeUIView(context: Context) -> UITextView {
        let view = SelectableTextView()
        view.isEditable = false
        view.isSelectable = true
        view.isScrollEnabled = false
        view.backgroundColor = .clear
        view.textContainerInset = .zero
        view.textContainer.lineFragmentPadding = 0
        view.adjustsFontForContentSizeCategory = true
        view.linkTextAttributes = linkTextAttributes
        view.delegate = context.coordinator
        view.setContentCompressionResistancePriority(.required, for: .vertical)
        view.setContentHuggingPriority(.required, for: .vertical)
        let dismissTap = UITapGestureRecognizer(target: context.coordinator, action: #selector(Coordinator.dismissKeyboard))
        dismissTap.cancelsTouchesInView = false
        dismissTap.delegate = context.coordinator
        view.addGestureRecognizer(dismissTap)
        return view
    }

    func updateUIView(_ view: UITextView, context: Context) {
        context.coordinator.conversationLinkHandler = conversationLinkHandler
        let linkAttributes = linkTextAttributes
        if !NSDictionary(dictionary: view.linkTextAttributes).isEqual(to: linkAttributes) {
            view.linkTextAttributes = linkAttributes
        }
        switch text.streaming {
        case .plain(let streamingPlain):
            context.coordinator.updateStreamingPlain(streamingPlain, in: view)
        case .attributed(let streamingAttributed):
            context.coordinator.updateStreamingAttributed(streamingAttributed, in: view)
        case nil:
            context.coordinator.endStreaming()
            if context.coordinator.lastSet !== text.attributed {
                view.attributedText = text.attributed
                context.coordinator.textReplaced(text.attributed)
            }
        }
        guard let fade = text.fade else { return }
        context.coordinator.applyFade(fade, colors: fade.color == nil ? text.attributed : nil, in: view)
    }

    private var linkTextAttributes: [NSAttributedString.Key: Any] {
        let color = text.attributed.length > 0
            ? text.attributed.attribute(.foregroundColor, at: 0, effectiveRange: nil) as? UIColor ?? UIColor.label
            : UIColor.label
        return [
            .foregroundColor: color,
            .underlineStyle: NSUnderlineStyle([.single, .patternDot]).rawValue,
        ]
    }

    func sizeThatFits(_ proposal: ProposedViewSize, uiView: UITextView, context: Context) -> CGSize? {
        let unbounded: CGFloat = 100_000
        let maxWidth = proposal.width ?? unbounded
        let memo = context.coordinator
        let key = Coordinator.SizeKey(width: maxWidth, category: uiView.traitCollection.preferredContentSizeCategory)
        if let cached = memo.sizes[key] { return cached }
        let width = proposal.width ?? ceil(uiView.sizeThatFits(CGSize(width: unbounded, height: unbounded)).width)
        let height = uiView.sizeThatFits(CGSize(width: width, height: unbounded)).height
        let size = CGSize(width: width, height: ceil(height))
        memo.sizes[key] = size
        return size
    }

    func makeCoordinator() -> Coordinator {
        Coordinator(serviceManager: serviceManager, conversationLinkHandler: conversationLinkHandler)
    }

    final class Coordinator: NSObject, UITextViewDelegate, UIGestureRecognizerDelegate {
        struct SizeKey: Hashable {
            let width: CGFloat
            let category: UIContentSizeCategory
        }

        var lastSet: NSAttributedString?
        var sizes: [SizeKey: CGSize] = [:]
        private let serviceManager: ServiceManager
        private var fadedStart: Int?
        private var fade: SelectableText.Fade?
        private var fadeColors: NSAttributedString?
        private var fadeLength = 0
        private var streaming = StreamingState.none
        var conversationLinkHandler: LinkRouter?

        var isStreaming: Bool {
            if case .none = streaming { return false }
            return true
        }

        private enum StreamingState {
            case none
            case plain(utf8Count: Int, resetKey: Int, style: String)
            case attributed(NSAttributedString, resetKey: Int)
        }

        init(serviceManager: ServiceManager, conversationLinkHandler: LinkRouter?) {
            self.serviceManager = serviceManager
            self.conversationLinkHandler = conversationLinkHandler
        }

        func textReplaced(_ attributed: NSAttributedString) {
            lastSet = attributed
            fadedStart = nil
            fade = nil
            sizes.removeAll()
        }

        func applyFade(_ next: SelectableText.Fade, colors: NSAttributedString?, in view: UITextView) {
            guard let manager = view.textLayoutManager else { return }
            let storageLength = view.textStorage.length
            let length = colors.map { min(storageLength, $0.length) } ?? storageLength
            let liveStart = next.live.first.map { min($0.startIndex, length) }
            let dirtyStart = min(fadedStart ?? length, liveStart ?? length)
            fade = next
            fadeColors = colors
            fadeLength = length
            fadedStart = liveStart
            if manager.renderingAttributesValidator == nil {
                manager.renderingAttributesValidator = { [weak self] manager, fragment in
                    self?.renderFade(in: fragment.rangeInElement, manager: manager)
                }
            }
            guard dirtyStart < length, let dirty = manager.textRange(dirtyStart..<length) else { return }
            manager.removeRenderingAttribute(.foregroundColor, for: dirty)
            renderFade(in: dirty, manager: manager)
            guard let top = manager.textLayoutFragment(for: dirty.location)?.layoutFragmentFrame.minY else { return }
            view.setNeedsDisplayOfSubviews(below: top, in: view)
        }

        private func renderFade(in bounds: NSTextRange, manager: NSTextLayoutManager) {
            guard let fade, let content = manager.textContentManager else { return }
            let origin = content.documentRange.location
            let lower = content.offset(from: origin, to: bounds.location)
            let upper = min(content.offset(from: origin, to: bounds.endLocation), fadeLength)
            let live = fade.live
            for index in live.indices {
                let next = live.index(after: index)
                let start = max(lower, live[index].startIndex)
                let end = min(next < live.endIndex ? live[next].startIndex : upper, upper)
                guard end > start else { continue }
                let opacity = CGFloat(StreamingFadeText.opacity(
                    at: fade.now,
                    since: live[index].timestamp,
                    duration: Theme.Animation.streamFade
                ))
                if let color = fade.color {
                    guard let range = manager.textRange(start..<end) else { continue }
                    manager.addRenderingAttribute(.foregroundColor, value: color.withAlphaComponent(opacity), for: range)
                } else {
                    fadeColors?.enumerateAttribute(.foregroundColor, in: NSRange(start..<end)) { value, run, _ in
                        guard let range = manager.textRange(run.lowerBound..<run.upperBound) else { return }
                        let color = value as? UIColor ?? .label
                        manager.addRenderingAttribute(.foregroundColor, value: color.withAlphaComponent(opacity), for: range)
                    }
                }
            }
        }

        fileprivate func updateStreamingPlain(_ stream: SelectableText.StreamingPlain, in view: UITextView) {
            let style = SelectableText.styleKey(font: stream.font, color: stream.color, lineSpacing: stream.lineSpacing)
            let attributes = SelectableText.baseAttributes(
                font: stream.font,
                color: stream.color,
                lineSpacing: stream.lineSpacing
            )
            let total = stream.source.utf8.count
            guard case let .plain(previousCount, resetKey, previousStyle) = streaming,
                  previousStyle == style,
                  resetKey == stream.resetKey,
                  total >= previousCount else {
                let rendered = NSAttributedString(string: stream.source, attributes: attributes)
                view.attributedText = rendered
                streaming = .plain(utf8Count: total, resetKey: stream.resetKey, style: style)
                textReplaced(rendered)
                return
            }
            guard total > previousCount else { return }
            let delta = String(decoding: stream.source.utf8.suffix(total - previousCount), as: UTF8.self)
            view.textStorage.append(NSAttributedString(string: delta, attributes: attributes))
            streaming = .plain(utf8Count: total, resetKey: stream.resetKey, style: style)
            sizes.removeAll()
        }

        fileprivate func updateStreamingAttributed(_ stream: SelectableText.StreamingAttributed, in view: UITextView) {
            let next = stream.value
            guard case let .attributed(previous, resetKey) = streaming,
                  resetKey == stream.resetKey else {
                replaceStreamedAttributed(next, resetKey: stream.resetKey, in: view)
                return
            }
            if next.isEqual(to: previous) { return }
            guard next.length > previous.length,
                  next.attributedSubstring(from: NSRange(location: 0, length: previous.length)).isEqual(to: previous) else {
                replaceStreamedAttributed(next, resetKey: stream.resetKey, in: view)
                return
            }
            let delta = next.attributedSubstring(
                from: NSRange(location: previous.length, length: next.length - previous.length)
            )
            view.textStorage.append(delta)
            streaming = .attributed(next, resetKey: stream.resetKey)
            lastSet = next
            sizes.removeAll()
        }

        func endStreaming() {
            let wasStreaming = isStreaming
            streaming = .none
            if wasStreaming { sizes.removeAll() }
        }

        private func replaceStreamedAttributed(
            _ attributed: NSAttributedString,
            resetKey: Int,
            in view: UITextView
        ) {
            view.attributedText = attributed
            streaming = .attributed(attributed, resetKey: resetKey)
            textReplaced(attributed)
        }

        func textView(_ textView: UITextView, primaryActionFor textItem: UITextItem,
                      defaultAction: UIAction) -> UIAction? {
            if case .textAttachment = textItem.content { return nil }
            guard case let .link(url) = textItem.content else { return defaultAction }
            return UIAction { [weak self] _ in
                self?.open(url)
            }
        }

        func textViewDidChangeSelection(_ textView: UITextView) {
            guard let textView = textView as? SelectableTextView else { return }
            if textView.selectedRange.length > 0 {
                SelectableTextView.activeSelection = textView
            } else if SelectableTextView.activeSelection === textView {
                SelectableTextView.activeSelection = nil
            }
        }

        func textView(_ textView: UITextView, menuConfigurationFor textItem: UITextItem,
                      defaultMenu: UIMenu) -> UITextItem.MenuConfiguration? {
            if case .textAttachment = textItem.content { return nil }
            guard case let .link(url) = textItem.content else {
                return UITextItem.MenuConfiguration(menu: defaultMenu)
            }
            switch ConversationLinkDestination(url) {
            case .web, .external:
                return UITextItem.MenuConfiguration(menu: defaultMenu)
            case .conversationFile, .file:
                let open = UIAction(title: L10n.string("Open", comment: "Opens a file linked from an assistant message."),
                                    image: UIImage(systemName: "arrow.up.right.circle")) { [weak self] _ in
                    self?.open(url)
                }
                return UITextItem.MenuConfiguration(preview: nil, menu: UIMenu(children: [open]))
            case .unsupported:
                return nil
            }
        }

        private func open(_ url: URL) {
            if let conversationLinkHandler {
                conversationLinkHandler(url)
            } else {
                LinkOpener.open(url: url, serviceManager: serviceManager)
            }
        }

        @objc func dismissKeyboard(_ gesture: UITapGestureRecognizer) {
            guard let textView = gesture.view as? UITextView else { return }
            guard textView.selectedRange.length == 0 else {
                Log.ui.info("SelectableText.keepSelection chars=\(textView.selectedRange.length)")
                return
            }
            guard textView.window?.endEditing(true) == true else { return }
            Log.ui.info("SelectableText.dismissKeyboard via=transcriptTextTap")
        }

        func gestureRecognizer(_ gestureRecognizer: UIGestureRecognizer,
                               shouldRecognizeSimultaneouslyWith other: UIGestureRecognizer) -> Bool {
            true
        }
    }
}

private extension NSTextLayoutManager {
    func textRange(_ range: Range<Int>) -> NSTextRange? {
        guard let content = textContentManager,
              let start = content.location(documentRange.location, offsetBy: range.lowerBound),
              let end = content.location(start, offsetBy: range.count) else { return nil }
        return NSTextRange(location: start, end: end)
    }
}

private extension UIView {
    func setNeedsDisplayOfSubviews(below top: CGFloat, in root: UIView) {
        for subview in subviews where subview.convert(subview.bounds, to: root).maxY > top {
            if subview.subviews.isEmpty {
                subview.setNeedsDisplay()
            } else {
                subview.setNeedsDisplayOfSubviews(below: top, in: root)
            }
        }
    }
}

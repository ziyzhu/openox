import AppKit
import SwiftUI

struct ComposerTextViewInstaller: NSViewRepresentable {
    let textViewReference: ComposerTextViewReference
    let onHeightChange: (CGFloat) -> Void

    func makeCoordinator() -> Coordinator {
        Coordinator(textViewReference: textViewReference, onHeightChange: onHeightChange)
    }

    func makeNSView(context: Context) -> ProbeView {
        let view = ProbeView()
        view.install = { [weak view, weak coordinator = context.coordinator] in
            guard let view else { return }
            coordinator?.install(from: view)
        }
        return view
    }

    func updateNSView(_ view: ProbeView, context: Context) {
        context.coordinator.onHeightChange = onHeightChange
        context.coordinator.scheduleHeightUpdate()
        view.scheduleInstallation()
    }

    final class ProbeView: NSView {
        var install: (() -> Void)?

        override func viewDidMoveToWindow() {
            super.viewDidMoveToWindow()
            scheduleInstallation()
        }

        override func layout() {
            super.layout()
            scheduleInstallation()
        }

        override func hitTest(_ point: NSPoint) -> NSView? { nil }

        func scheduleInstallation() {
            DispatchQueue.main.async { [weak self] in self?.install?() }
        }
    }

    @MainActor
    final class Coordinator: NSObject {
        private let textViewReference: ComposerTextViewReference
        var onHeightChange: (CGFloat) -> Void
        weak var installedTextView: NSTextView?
        private var heightUpdateScheduled = false

        init(textViewReference: ComposerTextViewReference, onHeightChange: @escaping (CGFloat) -> Void) {
            self.textViewReference = textViewReference
            self.onHeightChange = onHeightChange
        }

        func install(from probe: NSView) {
            guard let root = probe.window?.contentView else { return }
            let targetFrame = probe.convert(probe.bounds, to: nil)
            let textView = textViews(in: root)
                .filter { !$0.isHiddenOrHasHiddenAncestor && $0.isEditable }
                .min { frameDistance(frame(of: $0), targetFrame) < frameDistance(frame(of: $1), targetFrame) }
            guard let textView, frameDistance(frame(of: textView), targetFrame) < 4 else { return }
            if installedTextView !== textView {
                if let installedTextView {
                    NotificationCenter.default.removeObserver(self, name: NSText.didChangeNotification, object: installedTextView)
                }
                installedTextView = textView
                textViewReference.textView = textView
                textView.insertionPointColor = Theme.Colors.primary.platformColor
                textView.writingToolsBehavior = .none
                textView.enclosingScrollView?.automaticallyAdjustsContentInsets = false
                textView.enclosingScrollView?.contentInsets = NSEdgeInsets()
                NotificationCenter.default.addObserver(self, selector: #selector(textDidChange), name: NSText.didChangeNotification, object: textView)
            }
            scheduleHeightUpdate()
        }

        func scheduleHeightUpdate() {
            guard !heightUpdateScheduled else { return }
            heightUpdateScheduled = true
            DispatchQueue.main.async { [weak self] in
                guard let self else { return }
                heightUpdateScheduled = false
                updateHeight()
            }
        }

        @objc private func textDidChange(_: Notification) {
            scheduleHeightUpdate()
        }

        private func updateHeight() {
            guard let textView = installedTextView, let manager = textView.textLayoutManager,
                  textView.bounds.width > 0 else { return }
            let caret = Theme.Colors.primary.platformColor
            if textView.insertionPointColor != caret { textView.insertionPointColor = caret }
            let lineHeight = max(PlatformChrome.textEditorMinimumHeight, textView.font?.lineHeight ?? 0)
            manager.ensureLayout(for: manager.documentRange)
            let fitted = manager.usageBoundsForTextContainer.height + textView.textContainerInset.height * 2
            onHeightChange(ceil(min(max(fitted, lineHeight), lineHeight * 10)))
        }

        private func frame(of view: NSView) -> CGRect {
            let scroll = view.enclosingScrollView ?? view
            return scroll.convert(scroll.bounds, to: nil)
        }

        private func textViews(in view: NSView) -> [NSTextView] {
            let current = (view as? NSTextView).map { [$0] } ?? []
            return current + view.subviews.flatMap(textViews)
        }

        private func frameDistance(_ lhs: CGRect, _ rhs: CGRect) -> CGFloat {
            abs(lhs.midX - rhs.midX) + abs(lhs.midY - rhs.midY) + abs(lhs.width - rhs.width)
        }
    }
}

@MainActor
final class ComposerTextViewReference {
    weak var textView: NSTextView?

    var hasMarkedText: Bool {
        textView?.hasMarkedText() ?? false
    }
}

extension View {
    func composerSubmitKey(_ reference: ComposerTextViewReference, perform submit: @escaping () -> Void) -> some View {
        writingToolsBehavior(.disabled).onKeyPress(keys: [.return], phases: .down) { press in
            guard !press.modifiers.contains(.shift), !press.modifiers.contains(.option), !reference.hasMarkedText else { return .ignored }
            submit()
            return .handled
        }
    }

    func composerCancelKey(perform cancel: @escaping () -> Bool) -> some View {
        onKeyPress(keys: [.escape], phases: .down) { _ in cancel() ? .handled : .ignored }
    }
}

import SwiftUI
import UIKit

struct ComposerTextViewInstaller: UIViewRepresentable {
    let textViewReference: ComposerTextViewReference
    let onHeightChange: (CGFloat) -> Void

    func makeCoordinator() -> Coordinator {
        Coordinator(
            textViewReference: textViewReference,
            onHeightChange: onHeightChange
        )
    }

    func makeUIView(context: Context) -> ProbeView {
        let view = ProbeView()
        view.install = { [weak view, weak coordinator = context.coordinator] in
            guard let view else { return }
            coordinator?.install(from: view)
        }
        return view
    }

    func updateUIView(_ view: ProbeView, context: Context) {
        context.coordinator.onHeightChange = onHeightChange
        context.coordinator.scheduleHeightUpdate()
        view.scheduleInstallation()
    }

    final class ProbeView: UIView {
        var install: (() -> Void)?

        override func didMoveToWindow() {
            super.didMoveToWindow()
            scheduleInstallation()
        }

        override func layoutSubviews() {
            super.layoutSubviews()
            scheduleInstallation()
        }

        func scheduleInstallation() {
            DispatchQueue.main.async { [weak self] in self?.install?() }
        }
    }

    @MainActor
    final class Coordinator: NSObject, UITextPasteDelegate {
        private let textViewReference: ComposerTextViewReference
        var onHeightChange: (CGFloat) -> Void
        weak var installedTextView: UITextView?
        private var heightUpdateScheduled = false

        init(
            textViewReference: ComposerTextViewReference,
            onHeightChange: @escaping (CGFloat) -> Void
        ) {
            self.textViewReference = textViewReference
            self.onHeightChange = onHeightChange
        }

        func install(from probe: UIView) {
            guard let window = probe.window else { return }
            let targetFrame = probe.convert(probe.bounds, to: window)
            let textView = textViews(in: window)
                .filter { !$0.isHidden && $0.alpha > 0 }
                .min { frameDistance($0.convert($0.bounds, to: window), targetFrame)
                    < frameDistance($1.convert($1.bounds, to: window), targetFrame) }
            guard let textView,
                  frameDistance(textView.convert(textView.bounds, to: window), targetFrame) < 2 else { return }
            if installedTextView !== textView {
                if let installedTextView {
                    installedTextView.pasteDelegate = nil
                    NotificationCenter.default.removeObserver(
                        self,
                        name: UITextView.textDidChangeNotification,
                        object: installedTextView
                    )
                }
                installedTextView = textView
                textViewReference.textView = textView
                NotificationCenter.default.addObserver(
                    self,
                    selector: #selector(textDidChange),
                    name: UITextView.textDidChangeNotification,
                    object: textView
                )
            }
            textView.pasteDelegate = self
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
            guard let textView = installedTextView,
                  textView.bounds.width > 0 else { return }
            let fittedHeight = textView.sizeThatFits(CGSize(
                width: textView.bounds.width,
                height: .greatestFiniteMagnitude
            )).height
            let lineHeight = textView.font?.lineHeight ?? 22
            let textInsets = textView.textContainerInset.top + textView.textContainerInset.bottom
            let minimumHeight = max(40, lineHeight + textInsets)
            let maximumHeight = minimumHeight + lineHeight * 5
            let clampedHeight = min(max(fittedHeight, minimumHeight), maximumHeight)
            let scale = textView.window?.screen.scale ?? 1
            onHeightChange(ceil(clampedHeight * scale) / scale)
        }

        func textPasteConfigurationSupporting(
            _ textPasteConfigurationSupporting: any UITextPasteConfigurationSupporting,
            combineItemAttributedStrings itemStrings: [NSAttributedString],
            for textRange: UITextRange
        ) -> NSAttributedString {
            guard !PlatformPasteboard.hasImages else {
                let combined = NSMutableAttributedString()
                itemStrings.forEach(combined.append)
                return combined
            }
            return NSAttributedString(string: itemStrings.map(\.string).joined())
        }

        private func textViews(in view: UIView) -> [UITextView] {
            let current = (view as? UITextView).map { [$0] } ?? []
            return current + view.subviews.flatMap(textViews)
        }

        private func frameDistance(_ lhs: CGRect, _ rhs: CGRect) -> CGFloat {
            abs(lhs.midX - rhs.midX)
                + abs(lhs.midY - rhs.midY)
                + abs(lhs.width - rhs.width)
        }
    }
}

@MainActor
final class ComposerTextViewReference {
    weak var textView: UITextView?

    var hasMarkedText: Bool {
        textView?.markedTextRange != nil
    }
}

extension View {
    func composerSubmitKey(_ reference: ComposerTextViewReference, perform submit: @escaping () -> Void) -> some View { self }

    func composerCancelKey(perform cancel: @escaping () -> Bool) -> some View { self }
}

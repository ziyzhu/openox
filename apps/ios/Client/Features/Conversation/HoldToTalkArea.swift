import SwiftUI
import UIKit

struct HoldToTalkArea: UIViewRepresentable {
    let canBegin: Bool
    let onPress: () -> Void
    let onMove: (CGPoint, CGFloat) -> Void
    let onLift: () -> Void
    let onCancel: () -> Void

    func makeUIView(context: Context) -> Probe {
        Probe()
    }

    func updateUIView(_ view: Probe, context: Context) {
        view.canBegin = canBegin
        view.onPress = onPress
        view.onMove = onMove
        view.onLift = onLift
        view.onCancel = onCancel
    }

    static func dismantleUIView(_ view: Probe, coordinator: ()) {
        view.detach()
    }

    final class Probe: UIView, UIGestureRecognizerDelegate {
        var canBegin = true
        var onPress: (() -> Void)?
        var onMove: ((CGPoint, CGFloat) -> Void)?
        var onLift: (() -> Void)?
        var onCancel: (() -> Void)?
        private var origin = CGPoint.zero
        private lazy var press = UILongPressGestureRecognizer(target: self, action: #selector(pressChanged(_:)))

        override init(frame: CGRect) {
            super.init(frame: frame)
            isUserInteractionEnabled = false
            isAccessibilityElement = false
            press.minimumPressDuration = 0
            press.delegate = self
        }

        required init?(coder: NSCoder) { nil }

        override func didMoveToWindow() {
            super.didMoveToWindow()
            guard press.view !== window else { return }
            detach()
            window?.addGestureRecognizer(press)
        }

        func detach() {
            if press.state == .began || press.state == .changed, let onCancel {
                DispatchQueue.main.async(execute: onCancel)
            }
            press.view?.removeGestureRecognizer(press)
        }

        func gestureRecognizer(_ gestureRecognizer: UIGestureRecognizer, shouldReceive touch: UITouch) -> Bool {
            guard canBegin, window != nil, bounds.contains(touch.location(in: self)),
                  let controller = owningViewController, let touchedView = touch.view else { return false }
            return touchedView.isDescendant(of: controller.view)
        }

        private var owningViewController: UIViewController? {
            var responder: UIResponder? = next
            while let current = responder {
                if let controller = current as? UIViewController { return controller }
                responder = current.next
            }
            return nil
        }

        func gestureRecognizer(_ gestureRecognizer: UIGestureRecognizer, shouldRecognizeSimultaneouslyWith otherGestureRecognizer: UIGestureRecognizer) -> Bool {
            true
        }

        @objc private func pressChanged(_ gesture: UILongPressGestureRecognizer) {
            let point = gesture.location(in: window)
            switch gesture.state {
            case .began:
                origin = point
                onPress?()
            case .changed:
                onMove?(point, hypot(point.x - origin.x, point.y - origin.y))
            case .ended:
                onMove?(point, hypot(point.x - origin.x, point.y - origin.y))
                onLift?()
            case .cancelled: onCancel?()
            default: break
            }
        }
    }
}

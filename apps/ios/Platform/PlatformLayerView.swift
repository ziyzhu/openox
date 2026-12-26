import SwiftUI
import UIKit

class PlatformLayerView: UIView {
    var hostLayer: CALayer { layer }
    var isInWindow: Bool { window != nil }

    override init(frame: CGRect) {
        super.init(frame: frame)
        isOpaque = false
        isUserInteractionEnabled = false
        registerForTraitChanges([UITraitUserInterfaceStyle.self]) { (self: Self, _: UITraitCollection) in
            self.appearanceChanged()
        }
    }

    required init?(coder: NSCoder) {
        fatalError("init(coder:) has not been implemented")
    }

    func layoutLayers() {}
    func windowChanged() {}
    func appearanceChanged() {}

    func resolved(_ color: PlatformColor) -> CGColor {
        color.resolvedColor(with: traitCollection).cgColor
    }

    override func layoutSubviews() {
        super.layoutSubviews()
        layoutLayers()
    }

    override func didMoveToWindow() {
        super.didMoveToWindow()
        windowChanged()
    }
}

struct PlatformLayerRepresentable<LayerView: PlatformLayerView>: UIViewRepresentable {
    let make: () -> LayerView
    let update: (LayerView) -> Void
    let dismantle: (LayerView) -> Void

    final class Coordinator {
        var dismantle: (LayerView) -> Void

        init(dismantle: @escaping (LayerView) -> Void) {
            self.dismantle = dismantle
        }
    }

    func makeUIView(context: Context) -> LayerView {
        let view = make()
        update(view)
        return view
    }

    func updateUIView(_ view: LayerView, context: Context) {
        context.coordinator.dismantle = dismantle
        update(view)
    }

    func makeCoordinator() -> Coordinator { Coordinator(dismantle: dismantle) }

    static func dismantleUIView(_ view: LayerView, coordinator: Coordinator) {
        coordinator.dismantle(view)
    }
}

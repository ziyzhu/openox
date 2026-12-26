import AppKit
import SwiftUI

class PlatformLayerView: NSView {
    var hostLayer: CALayer { layer ?? CALayer() }
    var isInWindow: Bool { window != nil }
    override var isFlipped: Bool { true }

    override init(frame: CGRect) {
        super.init(frame: frame)
        wantsLayer = true
        layer = CALayer()
    }

    required init?(coder: NSCoder) {
        fatalError("init(coder:) has not been implemented")
    }

    func layoutLayers() {}
    func windowChanged() {}
    func appearanceChanged() {}

    func resolved(_ color: PlatformColor) -> CGColor {
        var resolved = color.cgColor
        effectiveAppearance.performAsCurrentDrawingAppearance { resolved = color.cgColor }
        return resolved
    }

    override func hitTest(_ point: NSPoint) -> NSView? { nil }

    override func layout() {
        super.layout()
        layoutLayers()
    }

    override func viewDidMoveToWindow() {
        super.viewDidMoveToWindow()
        windowChanged()
    }

    override func viewDidChangeEffectiveAppearance() {
        super.viewDidChangeEffectiveAppearance()
        appearanceChanged()
    }
}

struct PlatformLayerRepresentable<LayerView: PlatformLayerView>: NSViewRepresentable {
    let make: () -> LayerView
    let update: (LayerView) -> Void
    let dismantle: (LayerView) -> Void

    final class Coordinator {
        var dismantle: (LayerView) -> Void

        init(dismantle: @escaping (LayerView) -> Void) {
            self.dismantle = dismantle
        }
    }

    func makeNSView(context: Context) -> LayerView {
        let view = make()
        update(view)
        return view
    }

    func updateNSView(_ view: LayerView, context: Context) {
        context.coordinator.dismantle = dismantle
        update(view)
    }

    func makeCoordinator() -> Coordinator { Coordinator(dismantle: dismantle) }

    static func dismantleNSView(_ view: LayerView, coordinator: Coordinator) {
        coordinator.dismantle(view)
    }
}

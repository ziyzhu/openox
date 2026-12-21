import SwiftUI
import UIKit

struct SearchFieldIdentifier: UIViewRepresentable {
    let identifier: String

    func makeUIView(context: Context) -> Marker {
        Marker()
    }

    func updateUIView(_ view: Marker, context: Context) {
        view.identifier = identifier
        DispatchQueue.main.async { view.identifySearchField() }
    }

    final class Marker: UIView {
        var identifier = ""

        override func didMoveToWindow() {
            super.didMoveToWindow()
            DispatchQueue.main.async { self.identifySearchField() }
        }

        override func layoutSubviews() {
            super.layoutSubviews()
            identifySearchField()
        }

        func identifySearchField() {
            guard window != nil else { return }
            var ancestor = superview
            while let view = ancestor, !(view is UIWindow) {
                let fields = searchFields(in: view)
                if fields.count == 1 {
                    fields[0].accessibilityIdentifier = identifier
                    return
                }
                guard fields.isEmpty else { return }
                ancestor = view.superview
            }
        }

        private func searchFields(in view: UIView) -> [UISearchTextField] {
            if let field = view as? UISearchTextField { return [field] }
            return view.subviews.flatMap { searchFields(in: $0) }
        }
    }
}

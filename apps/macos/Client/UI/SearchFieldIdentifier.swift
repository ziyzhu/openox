import AppKit
import SwiftUI

struct SearchFieldIdentifier: NSViewRepresentable {
    let identifier: String

    func makeNSView(context: Context) -> NSView { NSView() }

    func updateNSView(_ view: NSView, context: Context) {
        DispatchQueue.main.async {
            guard let toolbar = view.window?.toolbar else { return }
            let fields = toolbar.items.compactMap { ($0 as? NSSearchToolbarItem)?.searchField }
            guard fields.count == 1 else { return }
            fields[0].setAccessibilityIdentifier(identifier)
        }
    }
}

import SwiftUI

struct SheetDismissToolbarButton: View {
    let accessibilityIdentifier: String
    let action: () -> Void

    var body: some View {
        PlatformDismissButton(action: action)
            .keyboardShortcut(.cancelAction)
            .accessibilityLabel("Close")
            .accessibilityIdentifier(accessibilityIdentifier)
    }
}

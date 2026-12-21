import AppKit
import SwiftUI

struct SafariView: View {
    let url: URL
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        EmptyView().onAppear {
            NSWorkspace.shared.open(url)
            dismiss()
        }
    }
}

import SwiftUI

struct PlatformDismissButton: View {
    let action: () -> Void

    var body: some View {
        Button("Done", action: action)
    }
}

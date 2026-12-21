import SwiftUI

struct CameraPicker: View {
    let onCapture: (PlatformImage?) -> Void

    var body: some View {
        EmptyView().onAppear { onCapture(nil) }
    }
}

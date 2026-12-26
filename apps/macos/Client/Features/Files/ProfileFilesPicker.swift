import AppKit
import SwiftUI

struct ProfileFilesPicker: View {
    let directory: URL
    let onSelection: (URL) -> Void
    let onCancel: () -> Void

    var body: some View {
        Color.clear
            .frame(width: 1, height: 1)
            .task {
                let panel = NSOpenPanel()
                panel.directoryURL = directory
                panel.canChooseFiles = true
                panel.canChooseDirectories = false
                panel.allowsMultipleSelection = false
                panel.isExtensionHidden = false
                Log.ui.info("ProfileFiles.browser present directory=\(directory.path)")
                let response = await panel.begin()
                guard response == .OK, let url = panel.url else { onCancel(); return }
                Log.ui.info("ProfileFiles.browser picked name=\(url.lastPathComponent)")
                onSelection(url)
            }
    }
}

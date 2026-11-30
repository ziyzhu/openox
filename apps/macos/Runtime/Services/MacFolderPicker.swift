import AppKit

nonisolated enum FolderBookmarks {
    static func make(_ url: URL) throws -> Data {
        try url.bookmarkData(options: .withSecurityScope, includingResourceValuesForKeys: [.isDirectoryKey], relativeTo: nil)
    }

    static func resolve(_ data: Data, stale: inout Bool) throws -> URL {
        try URL(resolvingBookmarkData: data, options: .withSecurityScope, bookmarkDataIsStale: &stale)
    }
}

@MainActor
enum FolderPicker {
    static func choose() async throws -> URL {
        let panel = NSOpenPanel()
        panel.title = "Mount folder — Ox"
        panel.message = "Allow Ox to access this folder from the current Profile."
        panel.prompt = "Mount Folder"
        panel.canChooseDirectories = true
        panel.canChooseFiles = false
        panel.allowsMultipleSelection = false
        NSApplication.shared.activate()
        return try await withOnceThrowingContinuation { resume in
            panel.begin { response in
                if response == .OK, let url = panel.url { resume(.success(url)) }
                else { resume(.failure(CancellationError())) }
            }
        }
    }
}

import PDFKit
import QuickLook
import SwiftUI

struct FileZoomPreview: Identifiable, Hashable {
    let file: FileItem
    let sourceID: String
    let scope: ProfileScope?

    init(file: FileItem, sourceID: String, scope: ProfileScope? = StorageRoot.currentScope) {
        self.file = file
        self.sourceID = sourceID
        self.scope = scope
    }

    var id: String { sourceID }

    static func == (lhs: Self, rhs: Self) -> Bool {
        lhs.sourceID == rhs.sourceID
    }

    func hash(into hasher: inout Hasher) {
        hasher.combine(sourceID)
    }
}

private struct FilePreviewNamespaceKey: EnvironmentKey {
    static let defaultValue: Namespace.ID? = nil
}

extension EnvironmentValues {
    var filePreviewNamespace: Namespace.ID? {
        get { self[FilePreviewNamespaceKey.self] }
        set { self[FilePreviewNamespaceKey.self] = newValue }
    }
}

private struct FilePreviewTransitionSource: ViewModifier {
    let file: FileItem
    let sourceID: String?

    @Environment(\.filePreviewNamespace) private var namespace

    @ViewBuilder
    func body(content: Content) -> some View {
        if let sourceID, let namespace {
            content.matchedTransitionSource(id: sourceID, in: namespace) { source in
                source
                    .clipShape(RoundedRectangle(cornerRadius: Theme.Radius.md, style: .continuous))
            }
        } else {
            content
        }
    }
}

extension View {
    func filePreviewTransitionSource(_ file: FileItem, sourceID: String?) -> some View {
        modifier(FilePreviewTransitionSource(file: file, sourceID: sourceID))
    }
}

struct FileScreen<Content: View, Actions: View>: View {
    let onDismiss: () -> Void
    let dismissIdentifier: String
    let content: (EdgeInsets) -> Content
    let actions: () -> Actions

    @ScaledMetric(relativeTo: .title3) private var iconButtonSize: CGFloat = PlatformChrome.iconButtonSize

    init(
        onDismiss: @escaping () -> Void,
        dismissIdentifier: String,
        @ViewBuilder content: @escaping (EdgeInsets) -> Content,
        @ViewBuilder actions: @escaping () -> Actions
    ) {
        self.onDismiss = onDismiss
        self.dismissIdentifier = dismissIdentifier
        self.content = content
        self.actions = actions
    }

    var body: some View {
        GeometryReader { geometry in
            ZStack(alignment: .top) {
                Rectangle().fill(Theme.Colors.conversationSurface)
                content(geometry.safeAreaInsets)
                    .padding(geometry.safeAreaInsets)
                HStack(spacing: Theme.Spacing.sm) {
                    closeButton
                    Spacer()
                    actions()
                }
                .padding(.top, geometry.safeAreaInsets.top + Theme.Spacing.sm)
                .padding(.horizontal, Theme.Spacing.md)
            }
            .ignoresSafeArea()
        }
        .statusBarHidden(true)
    }

    private var closeButton: some View {
        Button(action: onDismiss) {
            Image(systemName: "xmark")
                .font(.system(.title3, weight: .semibold))
                .foregroundStyle(Theme.Colors.onSurface)
                .frame(width: iconButtonSize, height: iconButtonSize)
                .contentShape(Circle())
        }
        .buttonStyle(.plain)
        .glassEffect(.regular.interactive(), in: Circle())
        .accessibilityLabel("Close file")
        .accessibilityIdentifier(dismissIdentifier)
    }
}

extension FileScreen where Actions == EmptyView {
    init(
        onDismiss: @escaping () -> Void,
        dismissIdentifier: String,
        @ViewBuilder content: @escaping (EdgeInsets) -> Content
    ) {
        self.init(onDismiss: onDismiss, dismissIdentifier: dismissIdentifier, content: content) { EmptyView() }
    }
}

struct FileNavigationPage: View {
    let file: FileItem
    let scope: ProfileScope?

    init(file: FileItem, scope: ProfileScope? = StorageRoot.currentScope) {
        self.file = file
        self.scope = scope
    }

    var body: some View {
        Group {
            if file.kind == .html {
                HTMLFileScreen(file: file, scope: scope)
            } else if file.isMarkdown {
                MarkdownFileScreen(file: file, scope: scope)
            }
        }
    }
}

struct FileZoomPreviewScreen: View {
    private enum LoadState: Equatable {
        case loading
        case ready
        case unavailable
    }

    let file: FileItem
    private let scope: ProfileScope?
    private let source: FilePreviewSource
    @State private var image: PlatformImage?
    @State private var pdfDocument: PDFDocument?
    @State private var snapshot: FilePreviewSnapshot?
    @State private var previewURL: URL?
    @State private var loadState = LoadState.loading
    @State private var closesWithQuickLook = false
    @Environment(\.dismiss) private var dismiss

    init(file: FileItem, scope: ProfileScope? = StorageRoot.currentScope) {
        self.file = file
        self.scope = scope
        source = FilePreviewSource(file: file, scope: scope)
    }

    @ViewBuilder
    var body: some View {
        preview
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .background(Theme.Colors.conversationSurface)
            .navigationTitle(file.userFacingName)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar(.visible, for: .navigationBar)
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    FileShareToolbarButton(file: file, scope: scope)
                }
            }
        .onAppear {
            Log.ui.info("FileZoomPreviewScreen.load filename=\(file.fileName) kind=\(file.kind.rawValue)")
        }
        .task(id: file.fileURL) {
            await loadFile()
        }
        .quickLookPreview($previewURL)
        .onChange(of: previewURL) { previous, current in
            guard previous != nil, current == nil, closesWithQuickLook else { return }
            dismiss()
        }
    }

    @ViewBuilder
    private var preview: some View {
        switch file.kind {
        case .image:
            imagePreview
        case .pdf:
            if let pdfDocument, loadState == .ready {
                ZoomablePDFView(document: pdfDocument, accessibilityLabel: file.userFacingName)
            } else if loadState == .loading {
                loading
            } else {
                unavailable
            }
        case .text, .file:
            if file.isSVG {
                imagePreview
            } else if let snapshot, loadState == .ready {
                openFileButton(snapshot)
            } else if loadState == .loading {
                loading
            } else {
                unavailable
            }
        case .html:
            unavailable
        }
    }

    @ViewBuilder
    private var imagePreview: some View {
        if let image, loadState == .ready {
            ZoomableImageView(image: image)
                .accessibilityLabel(file.userFacingName)
                .accessibilityIdentifier("files.preview.ready")
        } else if loadState == .loading {
            loading
        } else {
            unavailable
        }
    }

    @ViewBuilder
    private func openFileButton(_ snapshot: FilePreviewSnapshot) -> some View {
        if PlatformInput.canQuickLook(snapshot.url) {
            Button {
                previewURL = snapshot.url
            } label: {
                Label("Open File", systemImage: "doc")
            }
            .buttonStyle(.bordered)
            .accessibilityLabel(file.userFacingName)
        } else {
            unavailable
        }
    }

    private var loading: some View {
        ContentLoadingView(label: "Loading file…")
            .accessibilityIdentifier("files.preview.loading")
    }

    private var unavailable: some View {
        ContentUnavailableView(
            "File unavailable",
            systemImage: "questionmark.folder",
            description: Text(file.userFacingName)
        )
    }

    private func loadSnapshot() async throws {
        let loaded = try await source.snapshot()
        try Task.checkCancellation()
        snapshot = loaded
        loadState = .ready
        guard PlatformInput.canQuickLook(loaded.url) else { return }
        closesWithQuickLook = true
        previewURL = loaded.url
    }

    private func loadSVG() async throws {
        let loaded = try await WebSnapshot.image(svg: source.read(), width: 800)
        try Task.checkCancellation()
        image = loaded
        loadState = .ready
    }

    private func loadFile() async {
        image = nil
        pdfDocument = nil
        snapshot = nil
        loadState = .loading
        let started = ContinuousClock.now
        do {
            switch file.kind {
            case .image:
                let data = try await source.read()
                let loaded = await Task.detached(priority: .userInitiated) { PlatformImage(data: data) }.value
                try Task.checkCancellation()
                image = loaded
                loadState = loaded == nil ? .unavailable : .ready
            case .pdf:
                let data = try await source.read()
                let loaded = await Task.detached(priority: .userInitiated) { PDFDocument(data: data) }.value
                try Task.checkCancellation()
                pdfDocument = loaded
                loadState = loaded == nil ? .unavailable : .ready
            case .text, .file:
                if file.isSVG { try await loadSVG() } else { try await loadSnapshot() }
            case .html:
                loadState = .unavailable
            }
        } catch is CancellationError {
            return
        } catch {
            loadState = .unavailable
            Log.ui.error("FileZoomPreviewScreen.read file=\(file.fileName)", error: error)
        }
        Log.ui.info("FileZoomPreviewScreen.ready filename=\(file.fileName) kind=\(file.kind.rawValue) success=\(loadState == .ready) elapsed=\(ContinuousClock.now - started)")
    }
}

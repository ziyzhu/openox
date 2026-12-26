import SwiftUI

struct ImageWidgetView: View {
    enum Layout {
        case fit
        case tile
    }

    let image: ImageWidget
    var layout = Layout.fit
    var scope: ProfileScope? = StorageRoot.currentScope

    private enum LoadState {
        case loading
        case ready(PlatformImage)
        case failed
    }

    private struct Preview: Identifiable {
        let id = UUID()
        let image: PlatformImage
    }

    private struct LoadRequest: Equatable {
        let image: ImageWidget
        let retry: Int
    }

    @State private var state = LoadState.loading
    @State private var preview: Preview?
    @State private var retry = 0
    @Environment(\.conversationViewport) private var viewport

    var body: some View {
        surface
            .frame(maxWidth: .infinity, alignment: .leading)
            .onGeometryChange(for: CGRect.self) { $0.frame(in: .scrollView(axis: .vertical)) } action: { old, new in
                viewport?.contentResized(from: old, to: new)
            }
            .task(id: LoadRequest(image: image, retry: retry)) { await load() }
            .fullScreenCover(item: $preview) { preview in
                FileScreen(onDismiss: { self.preview = nil }, dismissIdentifier: A11yID.ConversationControls.Message.imageClose) { _ in
                    ZoomableImageView(image: preview.image)
                } actions: {
                    ImageShareButton(source: image.source, image: preview.image, scope: scope)
                }
            }
    }

    @ViewBuilder
    private var surface: some View {
        switch state {
        case .loading:
            ImageLoadingPlaceholder(layout: layout)
        case let .ready(loaded):
            Button { preview = Preview(image: loaded) } label: {
                content(loaded)
                    .clipShape(RoundedRectangle(cornerRadius: Theme.Radius.md, style: .continuous))
            }
            .buttonStyle(OxPressedSurfaceButtonStyle())
            .accessibilityLabel("Open image")
            .accessibilityHint("Pinch or double-tap to zoom")
            .accessibilityIdentifier(openIdentifier)
        case .failed:
            Button { retry += 1 } label: {
                VStack(spacing: Theme.Spacing.xs) {
                    Image(systemName: "photo")
                        .font(Theme.Icons.lg)
                    Text("Couldn't load image")
                        .font(Theme.Fonts.bodySm)
                    Text("Try Again")
                        .font(Theme.Fonts.bodySm)
                }
                .foregroundStyle(Theme.Colors.onSurfaceMuted)
                .placeholderFrame(layout)
                .placeholderCard()
            }
            .buttonStyle(OxPressedSurfaceButtonStyle())
            .accessibilityIdentifier(A11yID.ConversationControls.Message.imageRetry)
        }
    }

    @ViewBuilder
    private func content(_ loaded: PlatformImage) -> some View {
        switch layout {
        case .fit:
            Image(platformImage: loaded)
                .resizable()
                .scaledToFit()
                .frame(maxWidth: 320 * loaded.size.width / max(loaded.size.height, 1))
        case .tile:
            Color.clear
                .aspectRatio(1, contentMode: .fit)
                .overlay {
                    Image(platformImage: loaded)
                        .resizable()
                        .scaledToFill()
                }
                .contentShape(Rectangle())
        }
    }

    private var openIdentifier: String {
        switch image.source {
        case let .artifact(file): A11yID.ConversationControls.Message.file(file.id)
        case .remote: A11yID.ConversationControls.Message.imageOpen
        }
    }

    private func load() async {
        state = .loading
        do {
            let data: Data
            switch image.source {
            case let .artifact(file):
                data = try await FilePreviewSource(file: file, scope: scope).read()
            case let .remote(value):
                let request = try WebFetchRequest(url: value)
                guard request.url.scheme == "https" else { throw ImagePreparationError.invalid }
                let response = try await WebFetchClient.shared.fetch(request)
                guard response.ok, response.url.scheme == "https" else { throw ImagePreparationError.invalid }
                data = response.data
            }
            let loaded = if image.source.artifact?.isSVG == true {
                try await WebSnapshot.image(svg: data, width: 800)
            } else {
                try await Task.detached(priority: .userInitiated) {
                    let prepared = try ImagePreparer.prepare(data)
                    guard let image = PlatformImage(data: prepared.data) else { throw ImagePreparationError.invalid }
                    return image
                }.value
            }
            try Task.checkCancellation()
            state = .ready(loaded)
            Log.ui.info("ImageWidgetView.load ready source=\(image.source.artifact == nil ? "remote" : "file") bytes=\(data.count)")
        } catch is CancellationError {
        } catch {
            guard !Task.isCancelled else { return }
            state = .failed
            Log.ui.error("ImageWidgetView.load failed source=\(image.source.artifact == nil ? "remote" : "file")", error: error)
        }
    }
}

private struct ImageShareButton: View {
    let source: WidgetMediaSource
    let image: PlatformImage
    let scope: ProfileScope?

    @ScaledMetric(relativeTo: .title3) private var size: CGFloat = PlatformChrome.iconButtonSize

    var body: some View {
        share
            .buttonStyle(.plain)
            .glassEffect(.regular.interactive(), in: Circle())
            .accessibilityLabel("Share image")
            .accessibilityIdentifier(A11yID.ConversationControls.Message.imageShare)
    }

    @ViewBuilder
    private var share: some View {
        switch source {
        case let .artifact(file):
            FileShareButton(file: file, scope: scope) { label }
        case .remote:
            let item = Image(platformImage: image)
            ShareLink(item: item, preview: SharePreview("Image", image: item)) { label }
        }
    }

    private var label: some View {
        Image(systemName: "square.and.arrow.up")
            .font(.system(.title3, weight: .semibold))
            .foregroundStyle(Theme.Colors.onSurface)
            .frame(width: size, height: size)
            .contentShape(Circle())
    }
}

struct ImageLoadingPlaceholder: View {
    var layout = ImageWidgetView.Layout.fit

    var body: some View {
        CellularAutomatonLoader(size: 16, tint: Theme.Colors.onSurfaceMuted.dynamic)
            .placeholderFrame(layout)
            .placeholderCard()
            .accessibilityLabel("Loading image")
    }
}

private extension View {
    @ViewBuilder
    func placeholderFrame(_ layout: ImageWidgetView.Layout) -> some View {
        switch layout {
        case .fit:
            frame(maxWidth: .infinity).frame(height: 160)
        case .tile:
            frame(maxWidth: .infinity, maxHeight: .infinity).aspectRatio(1, contentMode: .fit)
        }
    }

    func placeholderCard() -> some View {
        background(Theme.Colors.surface, in: RoundedRectangle(cornerRadius: Theme.Radius.md, style: .continuous))
            .conversationCardOutline(cornerRadius: Theme.Radius.md)
    }
}

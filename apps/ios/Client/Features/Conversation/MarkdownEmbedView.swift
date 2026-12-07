import SwiftUI
import UniformTypeIdentifiers

struct MarkdownEmbedView: View {
    let alt: String
    let path: String
    var layout = ImageWidgetView.Layout.fit
    @Environment(\.conversationFileResolver) private var resolver
    @Environment(\.conversationLinkHandler) private var openLink
    @Environment(\.conversationViewport) private var viewport
    @State private var resolution: Resolution?

    private enum Resolution: Equatable {
        case found(FileItem)
        case removed
    }

    private struct ResolveKey: Equatable {
        let path: String
        let revision: Int?
    }

    var body: some View {
        if path.hasPrefix("https:") {
            if isRemoteVideo {
                VideoWidgetView(video: VideoWidget(source: .remote(path)))
            } else {
                ImageWidgetView(image: ImageWidget(source: .remote(path)), layout: layout)
            }
        } else {
            fileContent
        }
    }

    private var fileContent: some View {
        content
            .environment(\.conversationViewport, nil)
            .frame(maxWidth: .infinity, alignment: .leading)
            .onGeometryChange(for: CGRect.self) { $0.frame(in: .scrollView(axis: .vertical)) } action: { old, new in
                viewport?.contentResized(from: old, to: new)
            }
            .task(id: ResolveKey(path: path, revision: resolver?.revision)) {
                let file = await resolver?.resolve(path)
                guard !Task.isCancelled else { return }
                resolution = file.flatMap { $0.exists ? .found($0) : nil } ?? .removed
                Log.ui.info("MarkdownEmbed.resolve path=\(path) found=\(file?.exists == true)")
            }
    }

    @ViewBuilder
    private var content: some View {
        switch resolution {
        case nil where isImagePath:
            ImageLoadingPlaceholder(layout: layout)
        case nil:
            Color.clear.frame(height: 52)
        case .found(let file) where file.kind == .html:
            InlineCanvasCard(file: file, rowID: StableID.uuid("markdown.embed.\(path)"))
        case .found(let file) where file.kind == .image || file.isSVG:
            ImageWidgetView(image: ImageWidget(source: .artifact(file)), layout: layout)
        case .found(let file) where file.isVideo:
            VideoWidgetView(video: VideoWidget(source: .artifact(file)))
        case .found(let file):
            Button { open() } label: {
                FileCardView(file: file, footer: .name)
            }
            .buttonStyle(OxPressedSurfaceButtonStyle())
            .accessibilityHint(String(format: L10n.string("Opens %@"), file.userFacingName))
            .accessibilityIdentifier(A11yID.ConversationControls.Message.file(file.id))
        case .removed:
            removedLine
                .accessibilityLabel(String(format: L10n.string("%@, deleted file"), removedName))
                .accessibilityIdentifier(A11yID.ConversationControls.Message.file(removedName))
        }
    }

    private var removedLine: some View {
        Label {
            Text(removedName)
                .strikethrough()
        } icon: {
            Image(systemName: FileCardFormat(file: FileItem(fileName: removedName, directory: URL(fileURLWithPath: "/"))).symbol)
        }
        .font(Theme.Fonts.bodyMd)
        .foregroundStyle(Theme.Colors.onSurfaceMuted)
        .lineLimit(1)
        .truncationMode(.middle)
        .frame(minHeight: Theme.Size.minimumTouchTarget)
    }

    private var isImagePath: Bool {
        let ext = URL(fileURLWithPath: path).pathExtension
        return UTType(filenameExtension: ext)?.conforms(to: .image) == true
    }

    private var isRemoteVideo: Bool {
        guard let ext = URL(string: path)?.pathExtension.lowercased(), !ext.isEmpty else { return false }
        return ext == "m3u8" || UTType(filenameExtension: ext)?.conforms(to: .movie) == true
    }

    private var removedName: String {
        URL(fileURLWithPath: path).lastPathComponent
    }

    private func open() {
        guard let encoded = path.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed),
              let url = URL(string: encoded) else { return }
        openLink?(url)
    }
}

import SwiftUI
import WebKit

struct BrowserDownloadsBar: View {
    let page: WebPage
    private let activity = BrowserDownloads.shared.activity

    var body: some View {
        let items = activity.items(for: page)
        if !items.isEmpty {
            VStack(spacing: Theme.Spacing.xs) {
                ForEach(items) { item in
                    HStack(spacing: Theme.Spacing.sm) {
                        Image(systemName: "arrow.down.circle")
                            .foregroundStyle(Theme.Colors.onSurface)
                            .accessibilityHidden(true)
                        VStack(alignment: .leading, spacing: Theme.Spacing.xs) {
                            Text(item.name)
                                .font(Theme.Fonts.caption)
                                .foregroundStyle(Theme.Colors.onSurface)
                                .lineLimit(1)
                                .truncationMode(.middle)
                            ProgressView(item.progress)
                                .progressViewStyle(.linear)
                                .labelsHidden()
                                .accessibilityLabel(Text("Downloading \(item.name)"))
                                .accessibilityIdentifier("browser.download.\(item.id.uuidString)")
                        }
                        Button { BrowserDownloads.shared.cancel(item) } label: {
                            Image(systemName: "xmark")
                                .frame(width: Theme.Size.minimumTouchTarget, height: Theme.Size.minimumTouchTarget)
                                .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                        .foregroundStyle(Theme.Colors.onSurface)
                        .accessibilityLabel(Text("Cancel download"))
                        .accessibilityIdentifier("browser.download.cancel.\(item.id.uuidString)")
                    }
                    .padding(.leading, Theme.Spacing.md)
                    .glassEffect(.regular, in: Capsule())
                }
            }
            .padding(.horizontal, 20)
            .padding(.top, Theme.Spacing.sm)
            .transition(.move(edge: .top).combined(with: .opacity))
        }
    }
}

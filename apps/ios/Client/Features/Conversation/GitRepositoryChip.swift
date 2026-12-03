import SwiftUI

struct GitRepositoryChip: View {
    let repository: RemoteGitRepository
    let label: GitRepositoryLabel
    let onOpen: () -> Void

    var body: some View {
        Button {
            Log.ui.info("GitRepositoryChip.open summary=\(repository.summary != nil)")
            onOpen()
        } label: {
            HStack(spacing: 6) {
                Image(systemName: "book.closed")
                    .accessibilityHidden(true)
                labelText
            }
            .font(Theme.Fonts.labelMd)
            .foregroundStyle(Theme.Colors.onSurface)
            .lineLimit(1)
            .padding(.horizontal, Theme.Spacing.md)
            .frame(height: Theme.Size.chipHeight)
            .contentShape(Capsule())
        }
        .buttonStyle(.plain)
        .glassEffect(.regular.interactive(), in: Capsule())
        .minimumTouchTarget()
        .accessibilityLabel(Text("Git repository \(label.accessibilityText)"))
        .accessibilityIdentifier(A11yID.ConversationControls.GitRepository.chip(repository.root))
    }

    private var labelText: Text {
        guard let parent = label.parent else { return Text(verbatim: label.name) }
        return Text("\(Text(verbatim: "\(parent)/").foregroundStyle(Color(uiColor: Theme.Colors.onSurfaceMuted.uiColor)))\(Text(verbatim: label.name))")
    }
}

struct GitRepositoryLabel: Equatable {
    let name: String
    let parent: String?

    var accessibilityText: String { parent.map { "\($0)/\(name)" } ?? name }

    static func labels(for repositories: [RemoteGitRepository]) -> [String: GitRepositoryLabel] {
        let counts = Dictionary(grouping: repositories, by: \.name).mapValues(\.count)
        return Dictionary(uniqueKeysWithValues: repositories.map { repository in
            let parent = counts[repository.name, default: 0] > 1
                ? repository.root.split(separator: "/").dropLast().last.map(String.init)
                : nil
            return (repository.root, GitRepositoryLabel(name: repository.name, parent: parent))
        })
    }
}

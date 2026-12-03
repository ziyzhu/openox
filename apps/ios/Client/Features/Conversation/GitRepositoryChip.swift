import SwiftUI

struct GitRepositoryChip: View {
    let repository: RemoteGitRepository
    let label: GitRepositoryLabel
    let agentName: String?

    @State private var isPresented = false

    var body: some View {
        Button {
            Log.ui.info("GitRepositoryChip.open remote=\(repository.remote != nil)")
            isPresented = true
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
        .popover(isPresented: $isPresented, arrowEdge: .bottom) {
            details
                .presentationCompactAdaptation(horizontal: .popover, vertical: .popover)
        }
    }

    private var labelText: Text {
        guard let parent = label.parent else { return Text(verbatim: label.name) }
        return Text("\(Text(verbatim: "\(parent)/").foregroundStyle(Color(uiColor: Theme.Colors.onSurfaceMuted.uiColor)))\(Text(verbatim: label.name))")
    }

    private var details: some View {
        VStack(alignment: .leading, spacing: Theme.Spacing.sm) {
            Text(verbatim: repository.name)
                .font(Theme.Fonts.title)
            Text(verbatim: Self.displayPath(repository.root))
                .font(.footnote.monospaced())
                .foregroundStyle(Theme.Colors.onSurfaceMuted)
                .textSelection(.enabled)
                .accessibilityIdentifier(A11yID.ConversationControls.GitRepository.path)
            if let remote = repository.remote.flatMap(URL.init(string:)), let host = remote.host() {
                Divider()
                Link(destination: remote) {
                    HStack {
                        Text("Remote")
                            .foregroundStyle(Theme.Colors.onSurface)
                        Spacer(minLength: Theme.Spacing.md)
                        Text(verbatim: host + remote.path())
                            .lineLimit(1)
                            .truncationMode(.middle)
                        Image(systemName: "arrow.up.right")
                            .accessibilityHidden(true)
                    }
                    .font(Theme.Fonts.bodyMd)
                    .frame(minHeight: Theme.Size.minimumTouchTarget)
                }
                .accessibilityIdentifier(A11yID.ConversationControls.GitRepository.remote)
            }
            if let agentName {
                Divider()
                HStack {
                    Text("On")
                    Spacer(minLength: Theme.Spacing.md)
                    Text(verbatim: agentName)
                        .foregroundStyle(Theme.Colors.onSurfaceMuted)
                }
                .font(Theme.Fonts.bodyMd)
                .frame(minHeight: Theme.Size.minimumTouchTarget)
            }
        }
        .padding(Theme.Spacing.lg)
        .frame(minWidth: 280, idealWidth: 320, maxWidth: 360, alignment: .leading)
    }

    static func displayPath(_ path: String) -> String {
        let parts = path.split(separator: "/", omittingEmptySubsequences: false)
        guard parts.count > 3, parts[1] == "Users" || parts[1] == "home" else { return path }
        return (["~"] + parts.dropFirst(3)).joined(separator: "/")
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

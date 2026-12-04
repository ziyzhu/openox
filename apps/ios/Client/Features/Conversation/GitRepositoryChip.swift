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

struct GitRepositoryTurnChip: View {
    let label: GitRepositoryLabel
    let accessibilityIdentifier: String
    let onOpen: () -> Void

    var body: some View {
        Button(action: onOpen) {
            HStack(spacing: 6) {
                Image(systemName: "book.closed")
                    .frame(width: 16, height: 20)
                    .accessibilityHidden(true)
                Text(verbatim: label.accessibilityText)
                    .font(Theme.Fonts.caption)
                    .lineLimit(1)
                    .truncationMode(.middle)
                    .frame(maxWidth: 240, alignment: .leading)
            }
            .foregroundStyle(Theme.Colors.onSurfaceMuted)
            .padding(.leading, 8)
            .padding(.trailing, 10)
            .dashedChipOutline()
        }
        .buttonStyle(OxPressedSurfaceButtonStyle())
        .frame(minHeight: Theme.Size.minimumTouchTarget)
        .contentShape(Rectangle())
        .accessibilityLabel(Text("Git repository \(label.accessibilityText)"))
        .accessibilityIdentifier(accessibilityIdentifier)
    }
}

struct ConversationRepositories: Equatable {
    let repositories: [RemoteGitRepository]
    let workingDirectory: String?
    let open: (String) -> Void

    static func == (lhs: Self, rhs: Self) -> Bool {
        lhs.repositories.map(\.root) == rhs.repositories.map(\.root) && lhs.workingDirectory == rhs.workingDirectory
    }

    func used(by invocations: [Invocation]) -> [RemoteGitRepository] {
        guard !repositories.isEmpty else { return [] }
        let directories = invocations.flatMap { invocation -> [String] in
            guard invocation.name == "bash", let command = invocation.args.objectValue?["command"]?.stringValue else { return [] }
            return Self.gitDirectories(in: command, from: workingDirectory ?? "")
        }
        return repositories.filter { repository in directories.contains { Self.directory($0, isInside: repository.root) } }
    }

    private static func gitDirectories(in command: String, from workingDirectory: String) -> [String] {
        var current = workingDirectory
        var directories: [String] = []
        for segment in command.split(whereSeparator: { ";|&\n".contains($0) }) {
            var words = segment.split(separator: " ").map { $0.trimmingCharacters(in: CharacterSet(charactersIn: "\"'")) }
            while let first = words.first, first.range(of: "^[A-Za-z_][A-Za-z0-9_]*=", options: .regularExpression) != nil { words.removeFirst() }
            if words.first == "cd", words.count > 1 { current = resolve(words[1], from: current) }
            guard words.first == "git" else { continue }
            var directory = current
            var index = 1
            while index < words.count - 1, words[index].hasPrefix("-") {
                if words[index] == "-C" {
                    index += 1
                    directory = resolve(words[index], from: directory)
                }
                index += 1
            }
            directories.append(directory)
        }
        return directories
    }

    private static func resolve(_ path: String, from base: String) -> String {
        if path.hasPrefix("~") { return path }
        return URL(fileURLWithPath: path.hasPrefix("/") ? path : "\(base)/\(path)").standardizedFileURL.path
    }

    private static func directory(_ directory: String, isInside root: String) -> Bool {
        guard directory.hasPrefix("~") else { return directory == root || directory.hasPrefix(root + "/") }
        var components = directory.dropFirst().split(separator: "/")
        while !components.isEmpty {
            if root.hasSuffix("/" + components.joined(separator: "/")) { return true }
            components.removeLast()
        }
        return false
    }
}

private struct ConversationRepositoriesKey: EnvironmentKey {
    static let defaultValue: ConversationRepositories? = nil
}

extension EnvironmentValues {
    var conversationRepositories: ConversationRepositories? {
        get { self[ConversationRepositoriesKey.self] }
        set { self[ConversationRepositoriesKey.self] = newValue }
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

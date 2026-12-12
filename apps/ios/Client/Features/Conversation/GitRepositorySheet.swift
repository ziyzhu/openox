import SwiftUI

struct GitRepositorySheet: View {
    private enum Load: Equatable {
        case waiting
        case live(RemoteGitStatus)
        case stale(RemoteGitStatus?, String)
    }

    static let refreshInterval: Duration = .seconds(3)

    let conversation: Conversation
    let root: String

    @State private var load = Load.waiting
    @State private var switching: String?
    @State private var switchError: String?
    @Environment(\.dismiss) private var dismiss
    @Environment(\.scenePhase) private var scenePhase

    private var repository: RemoteGitRepository? {
        conversation.remoteAgent?.repositories?.first { $0.root == root }
    }

    private var status: RemoteGitStatus? {
        switch load {
        case .waiting: nil
        case .live(let status): status
        case .stale(let status, _): status
        }
    }

    private var name: String { repository?.name ?? (root as NSString).lastPathComponent }

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: SettingsLayout.sectionSpacing) {
                    if case .stale(_, let message) = load {
                        SettingsNoticeMessage(message: message, systemImage: "wifi.exclamationmark")
                            .accessibilityIdentifier(A11yID.ConversationControls.GitRepository.error)
                    }
                    repositorySection
                    commitsSection
                    changesSection
                }
                .settingsPagePadding()
            }
            .scrollIndicators(.hidden)
            .background(Theme.Colors.background)
            .navigationTitle(Text(verbatim: name))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    SheetDismissToolbarButton(accessibilityIdentifier: A11yID.ConversationControls.GitRepository.close) { dismiss() }
                }
                ToolbarItem(placement: .principal) {
                    HStack(spacing: Theme.Spacing.sm) {
                        Image(systemName: "book.closed")
                            .accessibilityHidden(true)
                        Text(verbatim: name)
                            .lineLimit(1)
                    }
                    .font(.headline)
                    .accessibilityAddTraits(.isHeader)
                }
            }
            .errorAlert("Couldn't Switch Branch", message: $switchError)
        }
        .accessibilityIdentifier(A11yID.ConversationControls.GitRepository.sheet)
        .task(id: scenePhase == .active) {
            guard scenePhase == .active else { return }
            await poll()
        }
    }

    private func poll() async {
        Log.ui.info("GitRepositorySheet.poll start")
        defer { Log.ui.info("GitRepositorySheet.poll stop") }
        while !Task.isCancelled {
            do {
                let next = try await conversation.remoteRepositoryStatus(root)
                if switching == nil { load = .live(next) }
            } catch is CancellationError {
                return
            } catch let error as RemoteAgentError where error.isMissingRepository {
                Log.ui.info("GitRepositorySheet.poll missing")
                dismiss()
                return
            } catch {
                Log.ui.info("GitRepositorySheet.poll failed", error: error)
                load = .stale(status, Self.failureMessage(error))
            }
            try? await Task.sleep(for: Self.refreshInterval)
        }
    }

    private func switchBranch(_ branch: String) {
        guard switching == nil, branch != status?.branch else { return }
        switching = branch
        Task {
            defer { switching = nil }
            do {
                load = .live(try await conversation.switchRemoteBranch(root, to: branch))
                Log.ui.info("GitRepositorySheet.switch ok")
            } catch {
                Log.ui.info("GitRepositorySheet.switch failed", error: error)
                switchError = error.localizedDescription
            }
        }
    }

    private static func failureMessage(_ error: Error) -> String {
        if case RemoteAgentError.remote(let message, _) = error, message.contains("Method not found") {
            return String(localized: "Update ox on this Mac to see live repository status.")
        }
        return String(localized: "Can't reach the Mac right now. Showing the last known status.")
    }

    private var repositorySection: some View {
        SettingsSection(layout: .group) {
            VStack(spacing: 0) {
                infoRow("Path") {
                    Text(verbatim: Self.displayPath(root))
                        .textSelection(.enabled)
                        .truncationMode(.head)
                }
                .accessibilityIdentifier(A11yID.ConversationControls.GitRepository.path)
                if let remote = repository?.remote.flatMap(URL.init(string:)) {
                    Divider().settingsContentInset()
                    Link(destination: remote) {
                        infoRow("Link") {
                            HStack(spacing: Theme.Spacing.xs) {
                                Text(verbatim: Self.shortRemote(remote))
                                Image(systemName: "arrow.up.right")
                                    .font(Theme.Icons.xs)
                            }
                            .foregroundStyle(Theme.Colors.primary)
                        }
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityIdentifier(A11yID.ConversationControls.GitRepository.remote)
                }
                Divider().settingsContentInset()
                branchRow
            }
        }
    }

    private var branchRow: some View {
        Menu {
            Picker(selection: Binding(get: { status?.branch ?? "" }, set: switchBranch)) {
                ForEach(status?.branches ?? [], id: \.self) { branch in
                    Text(verbatim: branch).tag(branch)
                }
            } label: {
                EmptyView()
            }
        } label: {
            SettingsDisclosureRow(
                title: "Branch",
                value: Text(verbatim: currentBranch),
                isLoading: switching != nil,
                indicator: "chevron.up.chevron.down"
            )
        }
        .buttonStyle(.plain)
        .disabled(switching != nil || (status?.branches ?? []).count < 2 || conversation.isBusy)
        .accessibilityIdentifier(A11yID.ConversationControls.GitRepository.branch)
    }

    private var currentBranch: String {
        if let switching { return switching }
        guard let branch = status?.branch ?? repository?.summary?.branch else {
            return status == nil && repository?.summary == nil ? "—" : String(localized: "Detached")
        }
        return branch
    }

    private func infoRow<Value: View>(_ title: LocalizedStringKey, @ViewBuilder value: () -> Value) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: Theme.Spacing.md) {
            Text(title)
                .font(Theme.Fonts.bodyMd)
                .foregroundStyle(Theme.Colors.onSurface)
            Spacer(minLength: 0)
            value()
                .font(Theme.Fonts.bodySm)
                .foregroundStyle(Theme.Colors.onSurfaceMuted)
                .lineLimit(1)
        }
        .settingsRowPadding()
    }

    @ViewBuilder
    private var commitsSection: some View {
        if let status {
            sectionHeader("Local Commits", count: status.ahead) {
                if status.commits.isEmpty {
                    emptyText(status.upstream == nil ? "No upstream branch" : "Everything is pushed")
                } else {
                    VStack(spacing: 0) {
                        ForEach(status.commits, id: \.sha) { commit in
                            GitCommitRow(conversation: conversation, root: root, commit: commit, isHead: commit.sha == status.commits.first?.sha)
                                .overlay(alignment: .top) {
                                    if commit.sha != status.commits.first?.sha { Divider().settingsContentInset() }
                                }
                        }
                    }
                    .settingsSurface()
                }
            }
        } else if load == .waiting {
            CellularAutomatonLoader.small
                .frame(maxWidth: .infinity)
                .padding(.vertical, Theme.Spacing.lg)
        }
    }

    @ViewBuilder
    private var changesSection: some View {
        if let status {
            sectionHeader("Pending Changes", count: status.changes) {
                if status.files.isEmpty {
                    emptyText("No uncommitted changes")
                } else {
                    VStack(spacing: 0) {
                        GitChangeList(conversation: conversation, root: root, commit: nil, files: status.files, indent: 0)
                        if status.truncated {
                            Divider().settingsContentInset()
                            emptyText("\(status.changes - status.files.count) more not shown")
                        }
                    }
                    .settingsSurface()
                }
            }
        }
    }

    private func sectionHeader<Content: View>(_ title: LocalizedStringKey, count: Int, @ViewBuilder content: () -> Content) -> some View {
        VStack(alignment: .leading, spacing: SettingsLayout.headerSpacing) {
            HStack {
                Text(title)
                Spacer(minLength: 0)
                if count > 0 { Text(count, format: .number).monospacedDigit() }
            }
            .font(Theme.Fonts.labelMd)
            .foregroundStyle(Theme.Colors.onSurfaceMuted)
            .settingsSectionHeaderInset()
            content()
        }
    }

    private func emptyText(_ text: LocalizedStringKey) -> some View {
        Text(text)
            .font(Theme.Fonts.bodySm)
            .foregroundStyle(Theme.Colors.onSurfaceMuted)
            .frame(maxWidth: .infinity, alignment: .leading)
            .settingsRowPadding()
            .settingsSurface(singleRow: true)
    }

    static func displayPath(_ path: String) -> String {
        let parts = path.split(separator: "/", omittingEmptySubsequences: false)
        guard parts.count > 3, parts[1] == "Users" || parts[1] == "home" else { return path }
        return (["~"] + parts.dropFirst(3)).joined(separator: "/")
    }

    static func shortRemote(_ url: URL) -> String {
        let path = url.path().trimmingCharacters(in: CharacterSet(charactersIn: "/"))
        return path.isEmpty ? (url.host() ?? url.absoluteString) : path
    }
}

struct GitChangeTree {
    enum Row: Identifiable {
        case folder(String)
        case file(RemoteGitStatus.Change, depth: Int)

        var id: String {
            switch self {
            case .folder(let path): "d:\(path)"
            case .file(let change, _): "f:\(change.path)"
            }
        }
    }

    let rows: [Row]

    init(_ changes: [RemoteGitStatus.Change]) {
        let groups = Dictionary(grouping: changes) { change in
            change.path.split(separator: "/").dropLast().joined(separator: "/")
        }
        rows = groups.keys.sorted { $0.localizedStandardCompare($1) == .orderedAscending }.flatMap { folder -> [Row] in
            let files = groups[folder, default: []]
                .sorted { $0.path.localizedStandardCompare($1.path) == .orderedAscending }
                .map { Row.file($0, depth: folder.isEmpty ? 0 : 1) }
            return folder.isEmpty ? files : [.folder(folder)] + files
        }
    }
}

private struct GitChangeList: View {
    let conversation: Conversation
    let root: String
    let commit: String?
    let files: [RemoteGitStatus.Change]
    let indent: Int

    var body: some View {
        let tree = GitChangeTree(files)
        ForEach(tree.rows) { row in
            Group {
                switch row {
                case .folder(let path):
                    GitFolderRow(path: path, depth: indent)
                case .file(let change, let depth):
                    GitChangeRow(conversation: conversation, root: root, commit: commit, change: change, depth: indent + depth)
                }
            }
            .overlay(alignment: .top) {
                if indent > 0 || row.id != tree.rows.first?.id { Divider().settingsContentInset() }
            }
        }
    }
}

private struct GitCommitRow: View {
    private enum Files: Equatable {
        case collapsed
        case loading
        case loaded(RemoteGitStatus.CommitFiles)
        case failed(String)
    }

    let conversation: Conversation
    let root: String
    let commit: RemoteGitStatus.Commit
    let isHead: Bool

    @State private var files = Files.collapsed
    @State private var load: Task<Void, Never>?
    @ScaledMetric(relativeTo: .body) private var titleCapHeight = UIFont.preferredFont(
        forTextStyle: .body,
        compatibleWith: UITraitCollection(preferredContentSizeCategory: .large)
    ).capHeight

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            Button(action: toggle) {
                HStack(alignment: .firstTextBaseline, spacing: Theme.Spacing.sm) {
                    Image(systemName: "chevron.right")
                        .font(Theme.Icons.xs)
                        .foregroundStyle(Theme.Colors.onSurfaceMuted)
                        .rotationEffect(.degrees(files == .collapsed ? 0 : 90))
                        .alignmentGuide(.firstTextBaseline) { $0[VerticalAlignment.center] + titleCapHeight / 2 }
                        .accessibilityHidden(true)
                    VStack(alignment: .leading, spacing: Theme.Spacing.xs) {
                        Text(verbatim: commit.subject)
                            .font(Theme.Fonts.bodyMd)
                            .foregroundStyle(Theme.Colors.onSurface)
                            .lineLimit(files == .collapsed ? 1 : nil)
                            .fixedSize(horizontal: false, vertical: true)
                        if isHead || commit.date != nil {
                            HStack(spacing: Theme.Spacing.sm) {
                                if isHead { GitHeadBadge() }
                                if let date = commit.date {
                                    Text(date, format: .dateTime.month(.abbreviated).day().hour().minute())
                                        .font(Theme.Fonts.caption)
                                        .foregroundStyle(Theme.Colors.onSurfaceMuted)
                                        .monospacedDigit()
                                }
                            }
                        }
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                }
                .settingsRowPadding()
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityIdentifier(A11yID.ConversationControls.GitRepository.commit(commit.sha))
            .accessibilityValue(files == .collapsed ? Text("Collapsed") : Text("Expanded"))
            .accessibilityHint(files == .collapsed ? Text("Show files") : Text("Hide files"))
            if files != .collapsed {
                expanded
                    .transition(.opacity)
            }
        }
    }

    @ViewBuilder
    private var expanded: some View {
        switch files {
        case .collapsed:
            EmptyView()
        case .loading:
            CellularAutomatonLoader.mini
                .frame(maxWidth: .infinity)
                .padding(.vertical, Theme.Spacing.sm)
        case .failed(let message):
            note(Text(verbatim: message))
        case .loaded(let loaded):
            if !loaded.body.isEmpty {
                Text(verbatim: loaded.body)
                    .font(Theme.Fonts.bodySm)
                    .foregroundStyle(Theme.Colors.onSurfaceMuted)
                    .textSelection(.enabled)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(.leading, Theme.Spacing.lg)
                    .settingsRowPadding()
                    .accessibilityIdentifier(A11yID.ConversationControls.GitRepository.commitBody(commit.sha))
            }
            if loaded.files.isEmpty {
                note(Text("No file changes"))
            } else {
                GitChangeList(conversation: conversation, root: root, commit: commit.sha, files: loaded.files, indent: 1)
                if loaded.truncated { note(Text("More files not shown")) }
            }
        }
    }

    private func note(_ text: Text) -> some View {
        text
            .font(Theme.Fonts.caption)
            .foregroundStyle(Theme.Colors.onSurfaceMuted)
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.leading, Theme.Spacing.lg)
            .settingsRowPadding()
    }

    private func toggle() {
        withAnimation(.spring(duration: 0.22, bounce: 0)) {
            files = files == .collapsed ? .loading : .collapsed
        }
        Log.ui.info("GitRepositorySheet.commitDisclosure expanded=\(files != .collapsed)")
        load?.cancel()
        guard files == .loading else { return }
        load = Task {
            do {
                let loaded = try await conversation.remoteRepositoryCommit(root, sha: commit.sha)
                guard !Task.isCancelled else { return }
                files = .loaded(loaded)
            } catch {
                guard !Task.isCancelled else { return }
                Log.ui.info("GitRepositorySheet.commit failed", error: error)
                files = .failed(error.localizedDescription)
            }
        }
    }
}

private struct GitHeadBadge: View {
    var body: some View {
        Text(verbatim: "HEAD")
            .font(Theme.Fonts.caption.monospaced().weight(.semibold))
            .foregroundStyle(Theme.Colors.primary)
            .padding(.horizontal, Theme.Spacing.xs)
            .padding(.vertical, 1)
            .background(Theme.Colors.primary.opacity(0.12), in: Capsule())
            .accessibilityLabel(Text("Head commit"))
    }
}

private struct GitFolderRow: View {
    let path: String
    let depth: Int

    var body: some View {
        HStack(spacing: Theme.Spacing.sm) {
            Image(systemName: "folder")
                .font(Theme.Fonts.bodySm)
                .foregroundStyle(Theme.Colors.onSurfaceMuted)
                .accessibilityHidden(true)
            Text(verbatim: path)
                .font(Theme.Fonts.bodySm.monospaced())
                .foregroundStyle(Theme.Colors.onSurfaceMuted)
                .lineLimit(1)
                .truncationMode(.head)
            Spacer(minLength: 0)
        }
        .padding(.leading, CGFloat(depth) * Theme.Spacing.lg)
        .settingsRowPadding()
    }
}

private struct GitChangeRow: View {
    private enum Diff: Equatable {
        case collapsed
        case loading
        case loaded(String, binary: Bool, truncated: Bool)
        case failed(String)
    }

    let conversation: Conversation
    let root: String
    let commit: String?
    let change: RemoteGitStatus.Change
    let depth: Int

    @State private var diff = Diff.collapsed
    @State private var load: Task<Void, Never>?

    private var name: String { String(change.path.split(separator: "/").last ?? Substring(change.path)) }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            Button(action: toggle) {
                HStack(spacing: Theme.Spacing.sm) {
                    Image(systemName: "chevron.right")
                        .font(Theme.Icons.xs)
                        .foregroundStyle(Theme.Colors.onSurfaceMuted)
                        .rotationEffect(.degrees(diff == .collapsed ? 0 : 90))
                    Text(verbatim: name)
                        .font(Theme.Fonts.bodySm.monospaced())
                        .foregroundStyle(Theme.Colors.onSurface)
                        .lineLimit(1)
                        .truncationMode(.middle)
                    Text(statusLabel)
                        .font(Theme.Fonts.caption)
                        .foregroundStyle(statusColor)
                    Spacer(minLength: Theme.Spacing.sm)
                    if (change.added ?? 0) + (change.deleted ?? 0) > 0 {
                        DiffChangeCounts(additions: change.added ?? 0, deletions: change.deleted ?? 0)
                    }
                }
                .padding(.leading, CGFloat(depth) * Theme.Spacing.lg)
                .settingsRowPadding()
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityIdentifier(A11yID.ConversationControls.GitRepository.change(change.path, commit: commit))
            .accessibilityValue(diff == .collapsed ? Text("Collapsed") : Text("Expanded"))
            .accessibilityHint(diff == .collapsed ? Text("Show changes") : Text("Hide changes"))
            if diff != .collapsed {
                expanded
                    .padding(.bottom, Theme.Spacing.md)
                    .transition(.opacity)
            }
        }
    }

    @ViewBuilder
    private var expanded: some View {
        switch diff {
        case .collapsed:
            EmptyView()
        case .loading:
            CellularAutomatonLoader.mini
                .frame(maxWidth: .infinity)
                .padding(.vertical, Theme.Spacing.sm)
        case .failed(let message):
            Text(verbatim: message)
                .font(Theme.Fonts.caption)
                .foregroundStyle(Theme.Colors.onSurfaceMuted)
                .settingsContentInset()
        case .loaded(let text, let binary, let truncated):
            let lines = DiffDocument(text).files.first?.hunks.flatMap(\.lines) ?? []
            VStack(alignment: .leading, spacing: Theme.Spacing.sm) {
                if binary {
                    note("Binary file changed")
                } else if lines.isEmpty {
                    note("No text changes")
                } else {
                    DiffHunkBody(lines: lines, fadeKey: nil, minWidth: 0)
                }
                if truncated { note("Diff too large to show in full") }
            }
        }
    }

    private func note(_ text: LocalizedStringKey) -> some View {
        Text(text)
            .font(Theme.Fonts.caption)
            .foregroundStyle(Theme.Colors.onSurfaceMuted)
            .settingsContentInset()
    }

    private func toggle() {
        withAnimation(.spring(duration: 0.22, bounce: 0)) {
            diff = diff == .collapsed ? .loading : .collapsed
        }
        Log.ui.info("GitRepositorySheet.fileDisclosure expanded=\(diff != .collapsed)")
        load?.cancel()
        guard diff == .loading else { return }
        load = Task {
            do {
                let loaded = try await conversation.remoteRepositoryDiff(root, path: change.path, commit: commit)
                guard !Task.isCancelled else { return }
                diff = .loaded(loaded.diff, binary: loaded.binary, truncated: loaded.truncated)
            } catch {
                guard !Task.isCancelled else { return }
                diff = .failed(error.localizedDescription)
            }
        }
    }

    private var statusLabel: LocalizedStringKey {
        switch change.status {
        case "A": "Added"
        case "D": "Deleted"
        case "R": "Renamed"
        case "U": "Conflict"
        case "?": "New"
        default: "Modified"
        }
    }

    private var statusColor: DynamicColor {
        switch change.status {
        case "A", "?": Theme.Colors.success
        case "D", "U": Theme.Colors.error
        default: Theme.Colors.onSurfaceMuted
        }
    }
}

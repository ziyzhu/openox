import SwiftUI

struct ConversationSidebar: View {
    enum ContentState {
        case loading
        case unavailable
        case ready
    }

    let contentState: ContentState
    let actionsEnabled: Bool
    let summaries: [ConversationMeta]
    let canLoadMore: Bool
    let activities: [UUID: Conversation.Activity]
    let selectedID: UUID?
    let onLoadMore: () async -> Void
    let onSearch: () async -> Void
    let onNewConversation: () -> Void
    let onOpen: (ConversationMeta) -> Void
    let onDelete: (ConversationMeta) -> Void
    let onRename: (ConversationMeta, String) -> Void
    let onToggleFavorite: (ConversationMeta) -> Void
    let onSettings: () -> Void

    private let edgeInset = PlatformChrome.sidebarInset
    @Environment(\.horizontalSizeClass) private var horizontalSizeClass

    @State private var renaming: ConversationMeta?
    @State private var pendingDelete: ConversationMeta?
    @State private var lastDeletedID: UUID?
    @State private var titleDraft = ""
    @State private var searchQuery = ""
    @State private var searchPresented = false
    @FocusState private var searchFocused: Bool
    @State private var visibleCount = 20

    private let pageSize = 20

    var body: some View {
        SidebarContainer {
            list
                .accessibilityIdentifier(A11yID.Sidebar.panel)
                .sidebarChrome(
                    isCompact: horizontalSizeClass == .compact,
                    header: header,
                    settings: settingsButton,
                    newConversation: newConversationButton
                )
        }
        .oxSearchable(
            text: $searchQuery,
            isPresented: $searchPresented,
            placement: PlatformChrome.sidebarSearchPlacement,
            prompt: Text(A11yLabel.search),
            accessibilityIdentifier: A11yID.Sidebar.search
        )
        .searchFocused($searchFocused)
        .onChange(of: searchQuery) { _, _ in visibleCount = pageSize }
        .onChange(of: searchPresented) { _, presented in
            if !presented { searchQuery = "" }
        }
        .task(id: searchPresented) {
            guard searchPresented else { return }
            await onSearch()
        }
        .onReceive(NotificationCenter.default.publisher(for: ClientCommand.notification)) { notification in
            guard ClientCommand(notification) == .searchConversations, actionsEnabled else { return }
            searchPresented = true
            searchFocused = true
        }
        .alert(A11yLabel.renameConversation, isPresented: Binding(
            get: { renaming != nil },
            set: { if !$0 { renaming = nil } }
        )) {
            TextField("Name", text: $titleDraft)
            Button("Cancel", role: .cancel) { renaming = nil }
            Button("Rename") {
                guard let meta = renaming else { return }
                renaming = nil
                onRename(meta, titleDraft)
            }
        }
        .alert("Delete this conversation?", isPresented: Binding(
            get: { pendingDelete != nil },
            set: { if !$0 { pendingDelete = nil } }
        )) {
            Button("Cancel", role: .cancel) { pendingDelete = nil }
            Button("Delete", role: .destructive) {
                guard let meta = pendingDelete else { return }
                pendingDelete = nil
                lastDeletedID = meta.id
                onDelete(meta)
            }
        } message: {
            Text("This removes the conversation from your history. This can't be undone.")
        }
    }

    private var newConversationButton: some View {
        Button {
            searchPresented = false
            onNewConversation()
        } label: {
            Image(systemName: "square.and.pencil")
                .font(.system(.body, weight: .semibold))
        }
        .accessibilityLabel(A11yLabel.newConversation)
        .accessibilityIdentifier(A11yID.Sidebar.newConversation)
        .disabled(!actionsEnabled)
    }

    private var settingsButton: some View {
        Button {
            searchPresented = false
            onSettings()
        } label: {
            Image(systemName: "gearshape")
                .font(.system(.body, weight: .semibold))
        }
        .accessibilityLabel(A11yLabel.settings)
        .accessibilityIdentifier(A11yID.Sidebar.settings)
        .disabled(!actionsEnabled)
    }

    private var header: some View {
        Text("Conversations")
            .font(Theme.Fonts.headline)
            .foregroundStyle(Theme.Colors.onSurface)
            .accessibilityAddTraits(.isHeader)
            .accessibilityIdentifier(A11yID.Sidebar.title)
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.horizontal, edgeInset)
        .padding(.bottom, Theme.Spacing.sm)
    }

    private var list: some View {
        let query = searchQuery.trimmingCharacters(in: .whitespacesAndNewlines)
        let matching = query.isEmpty
            ? summaries
            : summaries.filter { $0.displayTitle.localizedStandardContains(query) }
        let sorted = matching.sorted { $0.activityDate > $1.activityDate }
        var unread: [ConversationMeta] = [], running: [ConversationMeta] = []
        var pinned: [ConversationMeta] = [], rest: [ConversationMeta] = []
        for summary in sorted {
            switch activities[summary.id] {
            case .idle(.unread): unread.append(summary)
            case .running: running.append(summary)
            default: summary.isFavorite ? pinned.append(summary) : rest.append(summary)
            }
        }
        let ordered = unread + running + pinned + rest
        return ScrollView {
            LazyVStack(alignment: .leading, spacing: 0) {
                if contentState == .ready, ordered.isEmpty, !canLoadMore {
                    Text(LocalizedStringKey(query.isEmpty ? "No conversations yet" : "No conversations found"))
                        .font(Theme.Fonts.bodyMd)
                        .foregroundStyle(Theme.Colors.onSurfaceMuted)
                        .padding(.horizontal, edgeInset)
                        .padding(.vertical, 11)
                } else if contentState == .ready {
                    if !query.isEmpty, canLoadMore { searchLoadingRow }
                    ForEach(ordered.prefix(visibleCount)) { row($0) }
                    if ordered.count > visibleCount || (canLoadMore && query.isEmpty) {
                        CellularAutomatonLoader.small
                            .frame(maxWidth: .infinity)
                            .padding(.vertical, Theme.Spacing.md)
                            .accessibilityLabel("Loading your conversations…")
                            .task {
                                await Task.yield()
                                guard !Task.isCancelled else { return }
                                if ordered.count > visibleCount {
                                    visibleCount = min(visibleCount + pageSize, ordered.count)
                                } else {
                                    await onLoadMore()
                                }
                            }
                            .id("\(query):\(visibleCount):\(ordered.count)")
                    }
                }
                Color.clear.frame(height: Theme.Spacing.md)
            }
            .animation(Theme.Animation.dock, value: lastDeletedID)
            .padding(.top, Theme.Spacing.xs)
            .background(ImmediateScrollTouches())
        }
        .scrollIndicators(.hidden)
        .scrollEdgeEffectStyle(.soft, for: .top)
        .overlay {
            if contentState == .loading {
                CellularAutomatonLoader()
                    .accessibilityLabel("Loading your conversations…")
            }
        }
    }

    private var searchLoadingRow: some View {
        HStack(spacing: Theme.Spacing.sm) {
            CellularAutomatonLoader.small
                .frame(width: 20, height: 20)
            Text("Loading your conversations…")
                .font(Theme.Fonts.captionSm)
                .foregroundStyle(Theme.Colors.onSurfaceMuted)
        }
        .padding(.horizontal, edgeInset)
        .padding(.vertical, Theme.Spacing.sm)
        .accessibilityElement(children: .combine)
    }

    private func row(_ meta: ConversationMeta) -> some View {
        SidebarRow(
            meta: meta,
            activity: activities[meta.id] ?? .idle(.read),
            isSelected: PlatformChrome.highlightsPointer && meta.id == selectedID,
            edgeInset: edgeInset
        ) {
            Haptics.impact(.conversationOpened)
            searchFocused = false
            onOpen(meta)
        }
            .listRowBackground(Color.clear)
            .listRowSeparator(.hidden)
            .listRowInsets(EdgeInsets())
            .contextMenuPreviewShape()
            .contextMenu {
                Button {
                    onToggleFavorite(meta)
                } label: {
                    Label(
                        meta.isFavorite ? A11yLabel.unpin : A11yLabel.pin,
                        systemImage: meta.isFavorite ? "pin.slash" : "pin")
                }
                .accessibilityIdentifier(A11yID.Sidebar.favoriteRow(meta.id.uuidString))
                Button {
                    titleDraft = meta.displayTitle
                    renaming = meta
                } label: {
                    Label("Rename", systemImage: "pencil")
                }
                .accessibilityIdentifier(A11yID.Sidebar.renameRow(meta.id.uuidString))
                Button(role: .destructive) {
                    pendingDelete = meta
                } label: {
                    Label("Delete", systemImage: "trash")
                }
                .accessibilityIdentifier(A11yID.Sidebar.deleteRow(meta.id.uuidString))
            } preview: {
                ConversationContextMenuPreview(meta: meta)
            }
            .transition(.asymmetric(insertion: .identity, removal: .opacity.animation(Theme.Animation.quick)))
            .id(meta.id.uuidString)
    }

}

private struct SidebarRow: View {
    let meta: ConversationMeta
    let activity: Conversation.Activity
    let isSelected: Bool
    let edgeInset: CGFloat
    let onTap: () -> Void
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var hovered = false

    var body: some View {
        Button(action: onTap) {
            HStack(spacing: PlatformChrome.sidebarRowSpacing) {
                SidebarStatusDot(activity: activity, isPinned: meta.isFavorite)
                    .animation(reduceMotion ? nil : Theme.Animation.standard, value: activity)
                Text(title)
                    .font(Theme.Fonts.bodyMd)
                    .foregroundStyle(Theme.Colors.onSurface)
                    .lineLimit(1)
                    .truncationMode(.tail)
                    .contentTransition(.opacity)
                    .animation(reduceMotion ? nil : Theme.Animation.standard, value: title)
                    .frame(maxWidth: .infinity, alignment: .leading)
            }
        }
        .buttonStyle(SidebarRowButtonStyle(edgeInset: edgeInset, emphasis: isSelected ? 0.12 : (hovered ? 0.05 : 0)))
        .onHover { hovered = PlatformChrome.highlightsPointer && $0 }
        .animation(reduceMotion ? nil : .easeOut(duration: PlatformChrome.hoverFade), value: hovered)
        .accessibilityAddTraits(isSelected ? .isSelected : [])
        .accessibilityLabel(title)
        .accessibilityValue(accessibilityValue)
        .accessibilityIdentifier(A11yID.Sidebar.row(meta.id.uuidString))
    }

    private var title: String {
        meta.displayTitle.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    private var accessibilityValue: String {
        [favoriteAccessibilityValue, activityAccessibilityValue]
            .filter { !$0.isEmpty }
            .joined(separator: ", ")
    }

    private var favoriteAccessibilityValue: String {
        meta.isFavorite ? L10n.string("Pinned") : ""
    }

    private var activityAccessibilityValue: String {
        switch activity {
        case .idle(.read): ""
        case .idle(.unread): L10n.string("Unread")
        case .idle(.stopped): L10n.string("Stopped")
        case .idle(.failed): L10n.string("Failed")
        case .running(.thinking), .running(.streaming): L10n.string("Plowing")
        case .running(.awaiting(let action)): action.accessibilityValue
        }
    }
}

private struct SidebarStatusDot: View {
    let activity: Conversation.Activity
    let isPinned: Bool
    @Environment(\.accessibilityDifferentiateWithoutColor) private var differentiateWithoutColor

    var body: some View {
        ZStack {
            switch activity {
            case .idle(.read):
                if isPinned {
                    Circle()
                        .fill(Theme.Colors.onSurfaceMuted.dynamic)
                        .frame(width: 8, height: 8)
                } else {
                    Circle()
                        .strokeBorder(Theme.Colors.onSurfaceMuted.dynamic, lineWidth: 1)
                        .frame(width: 10, height: 10)
                }
            case .running(.thinking), .running(.streaming):
                CellularAutomatonLoader.mini
            case .running(.awaiting):
                mark(Theme.Colors.attention.dynamic, symbol: "exclamationmark.circle.fill")
            case .idle(.unread):
                mark(Theme.Colors.indicator.dynamic, symbol: "checkmark.circle.fill")
            case .idle(.stopped):
                mark(Theme.Colors.error.dynamic, symbol: "stop.circle.fill")
            case .idle(.failed):
                mark(Theme.Colors.error.dynamic, symbol: "xmark.circle.fill")
            }
        }
        .frame(width: 16, height: 16)
        .transition(.opacity.combined(with: .scale(scale: 0.8)))
        .accessibilityHidden(true)
    }

    @ViewBuilder
    private func mark(_ tint: Color, symbol: String) -> some View {
        if differentiateWithoutColor {
            Image(systemName: symbol)
                .font(.system(size: 11, weight: .bold))
                .foregroundStyle(tint)
        } else {
            Circle()
                .fill(tint)
                .frame(width: 8, height: 8)
        }
    }
}

private extension Conversation.Activity.AwaitingAction {
    var accessibilityValue: String {
        switch self {
        case .approval: L10n.string("Awaiting approval")
        case .reply: L10n.string("Awaiting reply")
        case .login: L10n.string("Awaiting log in")
        case .verification: L10n.string("Awaiting verification")
        case .payment: L10n.string("Awaiting payment")
        }
    }
}

private struct SidebarRowButtonStyle: ButtonStyle {
    let edgeInset: CGFloat
    var emphasis: Double = 0

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .padding(.horizontal, Theme.Spacing.sm)
            .padding(.vertical, PlatformChrome.highlightsPointer ? 6 : 9)
            .background {
                RoundedRectangle(cornerRadius: PlatformChrome.rowRadius, style: .continuous)
                    .fill(Theme.Colors.onSurface.opacity(configuration.isPressed ? 0.08 : emphasis))
            }
            .padding(.horizontal, edgeInset - Theme.Spacing.sm)
            .padding(.vertical, 2)
            .contentShape(Rectangle())
            .onChange(of: configuration.isPressed) { _, isPressed in
                if isPressed { Haptics.prepareImpact() }
            }
    }
}

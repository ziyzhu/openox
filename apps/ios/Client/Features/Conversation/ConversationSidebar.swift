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
    let onLoadMore: () async -> Void
    let onSearch: () async -> Void
    let onNewConversation: () -> Void
    let onOpen: (ConversationMeta) -> Void
    let onDelete: (ConversationMeta) -> Void
    let onRename: (ConversationMeta, String) -> Void
    let onToggleFavorite: (ConversationMeta) -> Void
    let onSettings: () -> Void

    private let edgeInset = Theme.Spacing.lg
    @Environment(\.horizontalSizeClass) private var horizontalSizeClass

    @State private var renaming: ConversationMeta?
    @State private var pendingDelete: ConversationMeta?
    @State private var lastDeletedID: UUID?
    @State private var titleDraft = ""
    @State private var searchQuery = ""
    @State private var searchPresented = false
    @State private var visibleCount = 20

    private let pageSize = 20

    var body: some View {
        NavigationStack {
            list
                .accessibilityIdentifier(A11yID.Sidebar.panel)
                .safeAreaBar(edge: .top, alignment: .leading, spacing: 0) { header }
                .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .top)
                .background(Theme.Colors.conversationSurface.opacity(horizontalSizeClass == .compact ? 0 : 1), ignoresSafeAreaEdges: .all)
                .containerBackground(Theme.Colors.conversationSurface.opacity(horizontalSizeClass == .compact ? 0 : 1), for: .navigation)
                .toolbar {
                    DefaultToolbarItem(kind: .search, placement: .bottomBar)
                    ToolbarSpacer(.fixed, placement: .bottomBar)
                    ToolbarItem(placement: .bottomBar) { settingsButton }
                    ToolbarSpacer(.fixed, placement: .bottomBar)
                    ToolbarItem(placement: .bottomBar) { newConversationButton }
                }
                .toolbarVisibility(horizontalSizeClass == .compact ? .hidden : .automatic, for: .navigationBar)
        }
        .oxSearchable(
            text: $searchQuery,
            isPresented: $searchPresented,
            placement: .toolbar,
            prompt: Text(A11yLabel.searchConversations),
            accessibilityIdentifier: A11yID.Sidebar.search
        )
        .onChange(of: searchQuery) { _, _ in visibleCount = pageSize }
        .task(id: searchPresented) {
            guard searchPresented else { return }
            await onSearch()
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
        let unread = sorted.filter { activities[$0.id] == .idle(.unread) }
        let read = sorted.filter { activities[$0.id] != .idle(.unread) }
        let ordered = unread + read.filter(\.isFavorite) + read.filter { !$0.isFavorite }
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
            .animation(.smooth(duration: 0.35), value: lastDeletedID)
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
            edgeInset: edgeInset
        ) {
            Haptics.impact(.conversationOpened)
            searchPresented = false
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
            .transition(.asymmetric(insertion: .identity, removal: .opacity.animation(.easeOut(duration: 0.15))))
            .id(meta.id.uuidString)
    }

}

private struct SidebarRow: View {
    let meta: ConversationMeta
    let activity: Conversation.Activity
    let edgeInset: CGFloat
    let onTap: () -> Void
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        Button(action: onTap) {
            HStack(spacing: edgeInset) {
                SidebarStatusDot(activity: activity, isPinned: meta.isFavorite)
                    .animation(reduceMotion ? nil : Theme.Animation.standard, value: activity)
                VStack(alignment: .leading, spacing: Theme.Spacing.xs) {
                    Text(meta.displayTitle)
                        .font(Theme.Fonts.bodyMd)
                        .foregroundStyle(Theme.Colors.onSurface)
                        .lineLimit(2)
                        .truncationMode(.tail)
                        .multilineTextAlignment(.leading)
                        .contentTransition(.opacity)
                        .animation(reduceMotion ? nil : Theme.Animation.standard, value: meta.displayTitle)
                    TimelineView(.everyMinute) { context in
                        Text(verbatim: [lastModifiedText(relativeTo: context.date), agentName].compactMap { $0 }.joined(separator: " · "))
                            .font(Theme.Fonts.bodySm)
                            .foregroundStyle(Theme.Colors.onSurfaceMuted)
                            .lineLimit(1)
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
            }
        }
        .buttonStyle(SidebarRowButtonStyle(edgeInset: edgeInset))
        .accessibilityLabel(meta.displayTitle)
        .accessibilityValue(accessibilityValue)
        .accessibilityIdentifier(A11yID.Sidebar.row(meta.id.uuidString))
    }

    private var agentName: String? {
        meta.remoteAgent.map { RemoteAgentDirectory.shared.displayName(for: $0.endpoint) }
    }

    private func lastModifiedText(relativeTo now: Date) -> String {
        var calendar = Calendar.current
        calendar.locale = AppLocale.resolvedLocale
        let isToday = calendar.isDate(meta.activityDate, inSameDayAs: now)
        let formatter = DateFormatter()
        formatter.locale = AppLocale.resolvedLocale
        formatter.dateStyle = isToday ? .none : .short
        formatter.timeStyle = isToday ? .short : .none
        return formatter.string(from: meta.activityDate)
    }

    private var accessibilityValue: String {
        let activity = activityAccessibilityValue
        let lastModified = lastModifiedText(relativeTo: Date())
        return [favoriteAccessibilityValue, agentName ?? "", lastModified, scheduledAccessibilityValue, activity]
            .filter { !$0.isEmpty }
            .joined(separator: ", ")
    }

    private var favoriteAccessibilityValue: String {
        meta.isFavorite ? L10n.string("Pinned") : ""
    }

    private var scheduledAccessibilityValue: String {
        meta.scheduleID == nil ? "" : L10n.string("Scheduled")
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
            case .idle(.read), .idle(.stopped):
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
                pulsingDot
            case .running(.awaiting):
                mark(Theme.Colors.attention.dynamic, symbol: "exclamationmark.circle.fill")
            case .idle(.unread):
                mark(Theme.Colors.indicator.dynamic, symbol: "checkmark.circle.fill")
            case .idle(.failed):
                mark(Theme.Colors.error.dynamic, symbol: "xmark.circle.fill")
            }
        }
        .frame(width: 16, height: 16)
        .transition(.opacity.combined(with: .scale(scale: 0.8)))
        .accessibilityHidden(true)
    }

    private var pulsingDot: some View {
        Circle()
            .fill(Theme.Colors.indicator.dynamic)
            .frame(width: 8, height: 8)
            .background {
                Circle()
                    .fill(Theme.Colors.indicator.dynamic)
                    .keyframeAnimator(initialValue: 0.0, repeating: true) { halo, expansion in
                        halo
                            .scaleEffect(1 + 2 * expansion)
                            .opacity(0.5 * (1 - expansion))
                    } keyframes: { _ in
                        CubicKeyframe(1, duration: 1.2)
                        LinearKeyframe(1, duration: 0.3)
                    }
            }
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

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .padding(.horizontal, Theme.Spacing.sm)
            .padding(.vertical, 9)
            .background {
                RoundedRectangle(cornerRadius: Theme.Radius.md, style: .continuous)
                    .fill(Theme.Colors.onSurface.opacity(configuration.isPressed ? 0.08 : 0))
            }
            .padding(.horizontal, edgeInset - Theme.Spacing.sm)
            .padding(.vertical, 2)
            .contentShape(Rectangle())
            .onChange(of: configuration.isPressed) { _, isPressed in
                if isPressed { Haptics.prepareImpact() }
            }
    }
}

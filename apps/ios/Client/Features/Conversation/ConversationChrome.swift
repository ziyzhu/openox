import SwiftUI

struct ConversationHeaderLayout<Sidebar: View, Center: View, Trailing: View>: View {
    let title: String
    let agentTitle: String?
    let parent: ConversationAgentButton.Parent?
    let onPickModel: () -> Void
    @ViewBuilder let sidebar: () -> Sidebar
    @ViewBuilder let center: () -> Center
    @ViewBuilder let trailing: () -> Trailing

    var body: some View {
        HStack(spacing: 8) {
            sidebar()
            center()
                .frame(maxWidth: .infinity)
            trailing()
        }
        .padding(.horizontal, Theme.Spacing.lg)
        .padding(.bottom, Theme.Spacing.xs)
    }
}

struct PlatformSplitContainer<Sidebar: View, Detail: View, Fallback: View>: View {
    @Binding var isSidebarVisible: Bool
    @ViewBuilder let sidebar: () -> Sidebar
    @ViewBuilder let detail: () -> Detail
    @ViewBuilder let fallback: () -> Fallback

    var body: some View { fallback() }
}

struct SidebarContainer<Content: View>: View {
    @ViewBuilder let content: () -> Content

    var body: some View { NavigationStack(root: content) }
}

extension View {
    func conversationTopBar<Content: View>(@ViewBuilder _ content: () -> Content) -> some View {
        safeAreaBar(edge: .top, spacing: 0, content: content)
    }

    func sidebarChrome(isCompact: Bool, header: some View, settings: some View, newConversation: some View) -> some View {
        safeAreaBar(edge: .top, alignment: .leading, spacing: 0) { header }
            .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .top)
            .background(Theme.Colors.conversationSurface.opacity(isCompact ? 0 : 1), ignoresSafeAreaEdges: .all)
            .containerBackground(Theme.Colors.conversationSurface.opacity(isCompact ? 0 : 1), for: .navigation)
            .toolbar {
                DefaultToolbarItem(kind: .search, placement: .bottomBar)
                ToolbarSpacer(.fixed, placement: .bottomBar)
                ToolbarItem(placement: .bottomBar) { settings }
                ToolbarSpacer(.fixed, placement: .bottomBar)
                ToolbarItem(placement: .bottomBar) { newConversation }
            }
            .toolbarVisibility(isCompact ? .hidden : .automatic, for: .navigationBar)
    }

    func sheetContentFrame() -> some View { self }

    func headerControlChrome() -> some View {
        buttonStyle(.plain).glassEffect(.regular.interactive(), in: Circle())
    }

    func headerMenuChrome() -> some View {
        glassEffect(.regular.interactive(), in: Circle())
    }
}

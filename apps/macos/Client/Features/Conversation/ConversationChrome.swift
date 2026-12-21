import SwiftUI

struct ConversationHeaderLayout<Sidebar: View, Center: View, Trailing: View>: View {
    let title: String
    let agentTitle: String?
    let parent: ConversationAgentButton.Parent?
    let onPickModel: () -> Void
    @ViewBuilder let sidebar: () -> Sidebar
    @ViewBuilder let center: () -> Center
    @ViewBuilder let trailing: () -> Trailing

    private var subtitle: String {
        let parentTitle = parent.map { $0.title ?? String(localized: "Deleted conversation") }
        return [parentTitle, agentTitle].compactMap(\.self).joined(separator: " · ")
    }

    var body: some View {
        Color.clear
            .frame(height: 0)
            .navigationTitle(title)
            .navigationSubtitle(subtitle)
            .toolbar {
                ToolbarItem(placement: .primaryAction) { agentControl }
                ToolbarSpacer(.fixed, placement: .primaryAction)
                ToolbarItem(placement: .primaryAction) { trailing() }
            }
    }

    @ViewBuilder
    private var agentControl: some View {
        if let parent {
            Menu {
                Button(action: parent.open) {
                    Label(parent.title.map { String(localized: "Open \($0)") } ?? String(localized: "Parent was deleted"),
                          systemImage: "arrow.turn.up.left")
                }
                .disabled(parent.title == nil)
                .accessibilityIdentifier(A11yID.ConversationControls.Children.parent)
                Button(action: onPickModel) {
                    Label("Agent and Model", systemImage: "slider.horizontal.3")
                }
                .accessibilityIdentifier(A11yID.ConversationControls.modelMenuItem)
            } label: {
                Label("Agent and Model", systemImage: "slider.horizontal.3")
            }
            .help("Agent and Model")
            .accessibilityIdentifier(A11yID.ConversationControls.agentPicker)
        } else {
            Button(action: onPickModel) {
                Label("Agent and Model", systemImage: "slider.horizontal.3")
            }
            .help("Agent and Model")
            .accessibilityIdentifier(A11yID.ConversationControls.agentPicker)
        }
    }
}

struct PlatformSplitContainer<Sidebar: View, Detail: View, Fallback: View>: View {
    @Binding var isSidebarVisible: Bool
    @ViewBuilder let sidebar: () -> Sidebar
    @ViewBuilder let detail: () -> Detail
    @ViewBuilder let fallback: () -> Fallback

    var body: some View {
        NavigationSplitView(columnVisibility: Binding(
            get: { isSidebarVisible ? .all : .detailOnly },
            set: { isSidebarVisible = $0 != .detailOnly }
        )) {
            sidebar()
                .navigationSplitViewColumnWidth(min: 220, ideal: 270, max: 400)
        } detail: {
            detail()
        }
    }
}

struct SidebarContainer<Content: View>: View {
    @ViewBuilder let content: () -> Content

    var body: some View { content() }
}

extension View {
    func conversationTopBar<Content: View>(@ViewBuilder _ content: () -> Content) -> some View {
        safeAreaInset(edge: .top, spacing: 0, content: content)
    }

    func sidebarChrome(isCompact: Bool, header: some View, settings: some View, newConversation: some View) -> some View {
        frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .top)
            .toolbar {
                ToolbarItem { newConversation.help("New Conversation") }
            }
    }

    func headerControlChrome() -> some View { self }

    func headerMenuChrome() -> some View {
        menuIndicator(.hidden)
    }

    func sheetContentFrame() -> some View {
        frame(minWidth: 560, idealWidth: 680, maxWidth: 900, minHeight: 460, idealHeight: 640, maxHeight: 900)
    }
}

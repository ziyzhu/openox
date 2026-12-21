import SwiftUI

struct ConversationHeader<Trailing: View>: View {
    let title: String
    var agentTitle: String?
    var parent: ConversationAgentButton.Parent?
    let iconButtonSize: CGFloat
    let onShowSidebar: () -> Void
    let onPickModel: () -> Void
    @ViewBuilder let trailing: () -> Trailing

    var body: some View {
        ConversationHeaderLayout(
            title: title,
            agentTitle: agentTitle,
            parent: parent,
            onPickModel: onPickModel,
            sidebar: { SidebarMenuButton(action: onShowSidebar) },
            center: { ConversationAgentButton(title: title, agent: agentTitle, parent: parent, size: iconButtonSize, action: onPickModel) },
            trailing: trailing
        )
    }
}

struct TemporaryConversationButton: View {
    let isActive: Bool
    let size: CGFloat
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            TemporaryConversationIcon(isActive: isActive)
                .foregroundStyle(Theme.Colors.onSurface)
                .frame(width: 29, height: 29)
                .frame(width: size, height: size)
                .contentShape(Circle())
        }
        .headerControlChrome()
        .help(isActive ? "Turn off temporary conversation" : "Start temporary conversation")
        .accessibilityLabel(isActive ? "Turn off temporary conversation" : "Start temporary conversation")
        .accessibilityValue(isActive ? "On" : "Off")
        .accessibilityAddTraits(isActive ? .isSelected : [])
        .accessibilityIdentifier(A11yID.ConversationControls.temporaryToggle)
    }
}

struct ConversationOverflowMenu<Content: View>: View {
    let size: CGFloat
    @ViewBuilder let content: () -> Content

    var body: some View {
        Menu(content: content) {
            Image(systemName: "ellipsis")
                .font(.system(.title3, weight: .semibold))
                .foregroundStyle(Theme.Colors.onSurface)
                .frame(width: size, height: size)
                .contentShape(Rectangle())
        }
        .headerMenuChrome()
        .help(A11yLabel.more)
        .accessibilityLabel(A11yLabel.more)
        .accessibilityIdentifier(A11yID.ConversationControls.more)
    }
}

struct SidebarMenuButton: View {
    let action: () -> Void

    @ScaledMetric(relativeTo: .title3) private var size: CGFloat = PlatformChrome.iconButtonSize

    var body: some View {
        Button(action: action) {
            VStack(alignment: .leading, spacing: 4) {
                Capsule().frame(width: 19, height: 2.5)
                Capsule().frame(width: 12, height: 2.5)
            }
            .foregroundStyle(Theme.Colors.onSurface)
            .frame(width: size, height: size)
            .contentShape(Circle())
        }
        .buttonStyle(.plain)
        .glassEffect(.regular.interactive(), in: Circle())
        .help(A11yLabel.openSidebar)
        .accessibilityLabel(A11yLabel.openSidebar)
        .accessibilityIdentifier(A11yID.ConversationControls.openSidebar)
    }
}

struct TemporaryConversationIcon: View {
    let isActive: Bool

    var body: some View {
        Image(isActive ? "icon.temporary.checked" : "icon.temporary")
            .resizable()
            .scaledToFit()
    }
}

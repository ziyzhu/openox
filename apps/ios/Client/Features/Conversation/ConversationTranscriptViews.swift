import SwiftUI
import Observation
import WebKit

private struct AttachmentThumb: View {
    let attachment: FileItem
    let sourceID: String
    let onOpen: (FileItem) -> Void

    var body: some View {
        FileThumbnail(
            attachment: attachment,
            style: .transcript,
            previewSourceID: sourceID
        )
        .contentShape(RoundedRectangle(cornerRadius: Theme.Radius.md, style: .continuous))
        .onTapGesture { onOpen(attachment) }
        .accessibilityAddTraits(.isButton)
    }
}

private struct AttachmentGrid<Cell: View>: View {
    let count: Int
    let alignment: Alignment
    @ViewBuilder let cell: (Int) -> Cell

    var body: some View {
        if count == 1 {
            cell(0)
        } else if count > 1 {
            Grid(alignment: alignment, horizontalSpacing: 6, verticalSpacing: 6) {
                ForEach(Array(stride(from: 0, to: count, by: 2)), id: \.self) { index in
                    GridRow {
                        cell(index)
                        if index + 1 < count {
                            cell(index + 1)
                        }
                    }
                }
            }
        }
    }
}

private struct ConversationFileRow: View {
    let file: FileItem
    var previewSourceID: String? = nil

    var body: some View {
        HStack(spacing: Theme.Spacing.md) {
            if file.exists {
                FileThumbnail(
                    attachment: file,
                    style: .row,
                    previewSourceID: previewSourceID
                )
            } else {
                Image(systemName: "trash")
                    .font(.title3)
                    .foregroundStyle(Theme.Colors.onSurfaceMuted)
                    .frame(width: 44, height: 44)
                    .background(Theme.Colors.conversationSurface, in: RoundedRectangle(cornerRadius: Theme.Radius.sm, style: .continuous))
            }
            VStack(alignment: .leading, spacing: Theme.Spacing.xs) {
                Text(file.userFacingName)
                    .font(Theme.Fonts.bodyMd)
                    .foregroundStyle(file.exists ? Theme.Colors.onSurface : Theme.Colors.onSurfaceMuted)
                    .lineLimit(2)
                    .multilineTextAlignment(.leading)
                if let typeName = file.userFacingTypeName, file.exists {
                    Text(typeName)
                        .font(Theme.Fonts.caption)
                        .foregroundStyle(Theme.Colors.onSurfaceMuted)
                } else if !file.exists {
                    Text("Deleted file")
                        .font(Theme.Fonts.caption)
                        .foregroundStyle(Theme.Colors.onSurfaceMuted)
                }
            }
            Spacer(minLength: Theme.Spacing.sm)
            if file.exists {
                Image(systemName: "chevron.right")
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(Theme.Colors.onSurfaceMuted)
            }
        }
        .frame(maxWidth: .infinity, minHeight: 52, alignment: .leading)
        .contentShape(Rectangle())
    }
}

struct ConversationInteractiveRowSurface: ViewModifier {
    func body(content: Content) -> some View {
        let shape = RoundedRectangle(cornerRadius: Theme.Radius.lg, style: .continuous)
        content
            .padding(.horizontal, Theme.Spacing.lg)
            .padding(.vertical, Theme.Spacing.md)
            .frame(minHeight: Theme.Size.minimumTouchTarget)
            .conversationCardOutline()
            .contentShape(shape)
    }
}

struct TurnEndingCard: View {
    private struct Action {
        let title: Text
        let accessibilityIdentifier: String
        let perform: () -> Void
    }

    private let title: Text
    private let systemImage: String
    private let iconTint: DynamicColor
    private let message: String?
    private let accessibilityIdentifier: String
    private let action: Action?

    static func stopped(onResume: (() -> Void)?) -> TurnEndingCard {
        TurnEndingCard(
            title: Text("Stopped"),
            systemImage: "stop.fill",
            iconTint: Theme.Colors.onSurfaceMuted,
            message: L10n.string("This reply was stopped before it finished.", comment: "Description on a stopped conversation reply card."),
            accessibilityIdentifier: "conversation.stopped",
            action: onResume.map {
                Action(
                    title: Text("Resume", comment: "Button on a stopped conversation reply that lets the agent continue where it stopped."),
                    accessibilityIdentifier: "conversation.stopped.resume",
                    perform: $0
                )
            }
        )
    }

    static func failed(message: String, onRetry: (() -> Void)?, onLogin: (() -> Void)? = nil) -> TurnEndingCard {
        TurnEndingCard(
            title: Text("Failed", comment: "Card shown after a conversation reply that ended with an error."),
            systemImage: "exclamationmark.circle.fill",
            iconTint: Theme.Colors.error,
            message: message,
            accessibilityIdentifier: "conversation.failed",
            action: onLogin.map {
                Action(
                    title: Text("Log in", comment: "Button that opens model provider authentication after a failed reply."),
                    accessibilityIdentifier: "conversation.failed.login",
                    perform: $0
                )
            } ?? onRetry.map {
                Action(
                    title: Text("Try Again", comment: "Button that tries a failed action again."),
                    accessibilityIdentifier: "conversation.failed.retry",
                    perform: $0
                )
            }
        )
    }

    @Environment(\.dynamicTypeSize) private var dynamicTypeSize

    var body: some View {
        Group {
            if dynamicTypeSize.isAccessibilitySize {
                VStack(alignment: .trailing, spacing: Theme.Spacing.sm) {
                    details
                        .frame(maxWidth: .infinity, alignment: .leading)
                    actionButton
                }
            } else {
                HStack(alignment: .bottom, spacing: Theme.Spacing.md) {
                    details
                        .frame(maxWidth: .infinity, alignment: .leading)
                    actionButton
                }
            }
        }
        .padding(.horizontal, Theme.Spacing.lg)
        .padding(.vertical, Theme.Spacing.md)
        .frame(maxWidth: .infinity, minHeight: Theme.Size.minimumTouchTarget, alignment: .leading)
        .conversationCardOutline()
        .padding(.horizontal, 4)
        .accessibilityElement(children: .contain)
    }

    private var details: some View {
        HStack(alignment: .firstTextBaseline, spacing: Theme.Spacing.sm) {
            Image(systemName: systemImage)
                .font(Theme.Fonts.labelMd)
                .foregroundStyle(iconTint)
                .accessibilityHidden(true)
            VStack(alignment: .leading, spacing: Theme.Spacing.xs) {
                title
                    .font(Theme.Fonts.labelMd)
                    .foregroundStyle(Theme.Colors.onSurface)
                    .accessibilityIdentifier(accessibilityIdentifier)
                if let message {
                    Text(message)
                        .font(Theme.Fonts.bodySm)
                        .foregroundStyle(Theme.Colors.onSurfaceMuted)
                        .fixedSize(horizontal: false, vertical: true)
                        .textSelection(.enabled)
                        .accessibilityIdentifier("\(accessibilityIdentifier).message")
                }
            }
        }
    }

    @ViewBuilder
    private var actionButton: some View {
        if let action {
            Button(action: action.perform) {
                action.title
                    .font(Theme.Fonts.labelMd)
                    .foregroundStyle(Theme.Colors.onSurface)
                    .lineLimit(1)
                    .padding(.horizontal, Theme.Spacing.lg)
                    .frame(minHeight: 36)
                    .background(Theme.Colors.surfaceSunken, in: Capsule(style: .continuous))
                    .frame(minHeight: Theme.Size.minimumTouchTarget)
                    .contentShape(Rectangle())
            }
            .buttonStyle(RequestButtonStyle())
            .accessibilityIdentifier(action.accessibilityIdentifier)
        }
    }
}

private struct TranscriptStatusDivider: View {
    let label: Text
    let systemImage: String
    let accessibilityIdentifier: String

    var body: some View {
        HStack(spacing: Theme.Spacing.sm) {
            line
            Label { label } icon: { Image(systemName: systemImage) }
                .fixedSize()
            line
        }
        .font(Theme.Fonts.caption)
        .foregroundStyle(Theme.Colors.onSurfaceMuted)
        .padding(.horizontal, 4)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(label)
        .accessibilityIdentifier(accessibilityIdentifier)
    }

    private var line: some View {
        Rectangle()
            .fill(Theme.Colors.onSurfaceMuted.opacity(0.2))
            .frame(height: 1)
    }
}

private struct ServiceInspectorRow: View {
    let link: ServiceInspectorLink
    let conversationID: UUID
    let rowID: UUID
    let pageMount: WebPageMountCoordinator
    @Environment(ServiceManager.self) private var serviceManager
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var isPresented = false

    private var service: Service? { serviceManager.inspectionService(domain: link.domain) }
    private var browserSession: ServiceBrowserActionSession? {
        guard let service, service.domain == BrowserFunctionCatalog.internalDomain else { return nil }
        return serviceManager.browserActionSessions.existingSession(for: conversationID, service: service)
    }
    private var canInspect: Bool {
        if link.pageID != nil { return page != nil }
        guard let service else { return false }
        guard service.domain == BrowserFunctionCatalog.internalDomain else { return true }
        return browserSession != nil
    }
    private var page: WebPage? {
        if let pageID = link.pageID {
            return service?.servicePage(id: pageID)?.page
        }
        return browserSession?.webPage
    }
    private var handoff: ServiceHandoffSession? {
        guard let pageID = link.pageID,
              let handoff = service?.conversationHandoffs[pageID],
              handoff.ownerID == conversationID else { return nil }
        return handoff.session
    }
    private var isInline: Bool {
        pageMount.isInline(page: page, ownerID: rowID)
    }
    private var subtitle: String {
        if let host = page?.url?.host(percentEncoded: false) { return host }
        return canInspect ? String(localized: "View live page") : String(localized: "Page unavailable")
    }
    private var placeholder: LivePageCard.Placeholder {
        if canInspect { return .invitation(String(localized: "Open to view the live page")) }
        return .unavailable(String(localized: "Page unavailable"))
    }
    private var inlinePage: WebPage? {
        isInline ? page : nil
    }
    private var activatePage: (() -> Void)? {
        guard canInspect, !isInline else { return nil }
        guard let page else { return nil }
        return { pageMount.activate(page: page, ownerID: rowID) }
    }
    private var expandPageAction: (() -> Void)? {
        canInspect ? { expandPage() } : nil
    }

    var body: some View {
        VStack(spacing: Theme.Spacing.sm) {
            browserCard
            if let handoff, handoff.phase == .running, !isPresented, isInline {
                ServiceHandoffActions(
                    cancelAccessibilityIdentifier: "conversation.service.login.\(rowID).cancel",
                    doneAccessibilityIdentifier: "conversation.service.login.\(rowID).done",
                    cancel: { finishLogin(handoff, completed: false) },
                    done: { finishLogin(handoff, completed: true) }
                )
            }
        }
        .fullScreenCover(isPresented: $isPresented, onDismiss: {
            if let page { pageMount.restore(page: page, ownerID: rowID) }
        }) {
            if let service {
                NavigationStack {
                    ServicePageInspector(service: service, browserSessionID: conversationID, pageID: link.pageID, handoff: handoff)
                }
                .onAppear {
                    if let page { pageMount.didMount(page: page, ownerID: rowID) }
                }
                .background {
                    WebPageDismantleSignal {
                        if let page { pageMount.didUnmount(page: page, ownerID: rowID) }
                    }
                }
            }
        }
        .onAppear {
            logInlineState(reason: "appear")
        }
        .onChange(of: isInline) { _, _ in
            logInlineState(reason: "placement")
        }
    }

    private var browserCard: some View {
        LivePageCard(
            service: service,
            fallbackSystemImage: "globe",
            title: link.serviceName,
            subtitle: subtitle,
            mount: nil,
            inlinePageAnchorID: inlinePage == nil ? nil : rowID,
            isCollapsed: !isInline,
            isPresented: false,
            placeholder: placeholder,
            activate: activatePage,
            expand: expandPageAction,
            cancel: nil,
            accessibilityIdentifier: A11yID.ConversationControls.Message.serviceInspector(link.domain),
            expandAccessibilityIdentifier: A11yID.ServiceInspector.open + ".\(rowID)",
            cancelAccessibilityIdentifier: ""
        )
    }

    private func finishLogin(_ handoff: ServiceHandoffSession, completed: Bool) {
        withAnimation(reduceMotion ? nil : Theme.Animation.handoff) {
            if completed { handoff.dismissPresentation() }
            else { handoff.cancel() }
            collapsePage()
        }
    }

    private func collapsePage() {
        guard let page else { return }
        pageMount.collapse(page: page, ownerID: rowID)
    }

    private func expandPage() {
        Task { @MainActor in
            if let page, pageMount.inlineOwnerID(for: page) != nil {
                guard await pageMount.detach(page: page, ownerID: rowID) else { return }
            }
            isPresented = true
        }
    }

    private func logInlineState(reason: String) {
        Log.webView.info("ServiceInspectorRow.inline reason=\(reason) row=\(rowID) mounted=\(isInline) session=\(browserSession != nil) page=\(page != nil)")
    }
}

struct ActivityBubble: View {
    private let label = L10n.string("Thinking")

    var body: some View {
        HStack(spacing: Theme.Spacing.sm) {
            CellularAutomatonLoader.small
            ShimmerText(text: AttributedString(label), lineLimit: 1)
            Spacer(minLength: 0)
        }
        .frame(maxWidth: .infinity, minHeight: 22, alignment: .leading)
        .accessibilityElement(children: .combine)
        .accessibilityLabel(label)
        .accessibilityIdentifier(A11yID.ConversationControls.activity)
    }
}

struct MessageControls {
    let onCopy: (String) -> Void
    let isCopied: Bool
    let canMutate: Bool
    let canBranch: Bool
    let onBranch: () -> Void
    let onRetry: () -> Void
    let onEdit: () -> Void
}

struct FileControls {
    let revision: Int
    let canMutate: Bool
    let onRename: (FileItem) -> Void
    let onDelete: (FileItem) -> Void
}

struct UserBubble: View {
    static let textInset = CGSize(width: 14, height: Theme.Spacing.md)
    static let shape = RoundedRectangle(cornerRadius: Theme.Radius.xl, style: .continuous)

    let text: String
    let attachments: [FileItem]
    let sourcePrefix: String
    let onOpenAttachment: (FileItem) -> Void

    var body: some View {
        VStack(alignment: .trailing, spacing: 6) {
            AttachmentGrid(count: attachments.count, alignment: .trailing, cell: attachmentThumb)
            if !text.isEmpty {
                Text(text)
                    .font(Theme.Fonts.bodyMd)
                    .foregroundStyle(Theme.Colors.onSurface)
                    .padding(.horizontal, Self.textInset.width)
                    .padding(.vertical, Self.textInset.height)
                    .background(Theme.Colors.bubble, in: Self.shape)
            }
        }
    }

    private func attachmentThumb(at index: Int) -> some View {
        let attachment = attachments[index]
        return AttachmentThumb(
            attachment: attachment,
            sourceID: "\(sourcePrefix):\(index):\(attachment.id)",
            onOpen: onOpenAttachment
        )
    }
}

private struct UserSkillBubble: View {
    let invocation: UserSkillInvocation
    let attachments: [FileItem]
    let sourcePrefix: String
    let onOpenAttachment: (FileItem) -> Void
    let onOpenSkill: (Skill) -> Void

    var body: some View {
        VStack(alignment: .trailing, spacing: 6) {
            if invocation.skill.owner == .system {
                UserBubble(
                    text: invocation.displayTitle,
                    attachments: attachments,
                    sourcePrefix: sourcePrefix,
                    onOpenAttachment: onOpenAttachment
                )
            } else {
                SkillBubble(skill: invocation.skill, onOpen: onOpenSkill)
            }

            if invocation.skill.owner != .system && (!invocation.argument.isEmpty || !attachments.isEmpty) {
                UserBubble(
                    text: invocation.argument,
                    attachments: attachments,
                    sourcePrefix: sourcePrefix,
                    onOpenAttachment: onOpenAttachment
                )
                .accessibilityElement(children: .combine)
                .accessibilityIdentifier(A11yID.ConversationControls.Message.user)
            }
        }
    }
}

private struct SkillBubble: View {
    let skill: Skill
    let onOpen: (Skill) -> Void

    var body: some View {
        Button { onOpen(skill) } label: {
            Text(verbatim: "/\(skill.displayName)")
                .font(Theme.Fonts.bodyMd)
                .foregroundStyle(Theme.Colors.onSurface)
                .padding(.horizontal, Theme.Spacing.lg)
                .padding(.vertical, Theme.Spacing.md)
                .conversationCardOutline(cornerRadius: Theme.Radius.xl)
                .contentShape(RoundedRectangle(cornerRadius: Theme.Radius.xl, style: .continuous))
        }
        .buttonStyle(OxPressedSurfaceButtonStyle())
        .accessibilityLabel("/\(skill.displayName), \(skill.description)")
        .accessibilityIdentifier(A11yID.ConversationControls.Message.skill(skill.name))
    }
}

private struct ScheduleBubble: View {
    let name: String

    var title: String {
        name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? L10n.string("Schedule") : name
    }

    var body: some View {
        Label(title, systemImage: "clock")
            .font(Theme.Fonts.bodyMd)
            .foregroundStyle(Theme.Colors.onSurface)
            .padding(.horizontal, Theme.Spacing.lg)
            .padding(.vertical, Theme.Spacing.md)
            .conversationCardOutline(cornerRadius: Theme.Radius.xl)
            .accessibilityElement(children: .ignore)
            .accessibilityLabel("\(L10n.string("Schedule")): \(title)")
    }
}

private struct InteractionResponseBubble: View {
    let response: UserInteractionResponse

    private var outcomeLabel: String {
        response.completed ? String(localized: "Done") : String(localized: "Cancelled")
    }

    var body: some View {
        Label(response.title, systemImage: response.completed ? "checkmark.circle.fill" : "xmark.circle.fill")
            .font(Theme.Fonts.bodyMd)
            .foregroundStyle(Theme.Colors.onSurface)
            .padding(.horizontal, Theme.Spacing.lg)
            .padding(.vertical, Theme.Spacing.md)
            .conversationCardOutline(cornerRadius: Theme.Radius.xl)
            .accessibilityElement(children: .ignore)
            .accessibilityLabel("\(response.title), \(outcomeLabel)")
            .accessibilityIdentifier("conversation.message.interaction")
    }
}

struct QueuedBubble: View {
    let message: Conversation.QueuedMessage
    let onOpenAttachment: (FileItem) -> Void
    let onOpenSkill: (Skill) -> Void
    let onEdit: () -> Void
    let onCancel: () -> Void

    var body: some View {
        VStack(alignment: .trailing, spacing: 4) {
            HStack {
                Spacer(minLength: 40)
                bubble
                    .opacity(0.55)
                    .contentShape(.contextMenuPreview, UserBubble.shape)
                    .contextMenu {
                        if message.canEdit {
                            Button(action: onEdit) {
                                Label(L10n.string("Edit queued messages", comment: "Action on a message sent while the agent was working; takes back every waiting message and joins them into the composer to edit."), systemImage: "pencil")
                            }
                        }
                    }
            }
            .accessibilityElement(children: message.skillInvocation == nil ? .combine : .contain)
            .accessibilityIdentifier(A11yID.ConversationControls.Message.user)
            HStack(spacing: 12) {
                deliveryControls
            }
            .font(Theme.Fonts.caption)
            .foregroundStyle(Theme.Colors.onSurfaceMuted)
            .padding(.trailing, 4)
        }
        .accessibilityElement(children: .contain)
    }

    @ViewBuilder
    private var bubble: some View {
        if let response = UserInteractionResponse.parse(message.text) {
            InteractionResponseBubble(response: response)
        } else if let scheduleName = message.scheduleName {
            ScheduleBubble(name: scheduleName)
        } else if let invocation = message.skillInvocation {
            UserSkillBubble(
                invocation: invocation,
                attachments: message.attachments,
                sourcePrefix: "queued:\(message.id.uuidString)",
                onOpenAttachment: onOpenAttachment,
                onOpenSkill: onOpenSkill
            )
        } else {
            UserBubble(
                text: message.text,
                attachments: message.attachments,
                sourcePrefix: "queued:\(message.id.uuidString)",
                onOpenAttachment: onOpenAttachment
            )
        }
    }

    @ViewBuilder
    private var deliveryControls: some View {
        switch message.delivery {
        case .queued:
            if message.canEdit {
                editButton {
                    Image(systemName: "pencil")
                        .frame(minWidth: 24, minHeight: 24)
                }
            }
            Button(action: onCancel) {
                HStack(spacing: 3) {
                    Image(systemName: "clock")
                    Text("Queued", comment: "Tag on a conversation message the user sent while the agent was still working; it is delivered when the current turn finishes. Tapping cancels it.")
                    Image(systemName: "xmark.circle.fill")
                }
            }
            .buttonStyle(OxPressedSurfaceButtonStyle())
            .accessibilityLabel(L10n.string("Cancel queued message", comment: "Accessibility label for the button that cancels a message queued while the agent is working."))
            .accessibilityIdentifier(A11yID.ConversationControls.Message.cancelQueued)
        case .steering:
            if message.canEdit {
                editButton {
                    Text("Edit", comment: "Context menu action on a sent message that loads its text back into the composer to edit and regenerate the reply.")
                        .frame(minHeight: 24)
                }
            } else {
                Text("Sending", comment: "Tag on a conversation message the user sent while the agent was working; the agent reads it after its current step.")
            }
        }
    }

    private func editButton(@ViewBuilder label: () -> some View) -> some View {
        Button(action: onEdit, label: label)
            .buttonStyle(OxPressedSurfaceButtonStyle())
            .accessibilityLabel(L10n.string("Edit queued messages", comment: "Action on a message sent while the agent was working; takes back every waiting message and joins them into the composer to edit."))
            .accessibilityIdentifier(A11yID.ConversationControls.Message.editQueued)
    }
}

struct BlockView: View, Equatable {
    let block: ConversationBlock
    let isLatestCanvas: Bool
    let isStreamingTail: Bool
    let conversationID: UUID
    let browserPageMount: WebPageMountCoordinator
    let isThinkingTail: Bool
    let remoteLinkLabel: String?
    var allowsLoader = true
    let controls: MessageControls
    let fileControls: FileControls
    let onOpenAttachment: (FileItem) -> Void
    let onOpenSkill: (Skill) -> Void
    let onOpenLink: (URL) -> Void
    @State private var links = LinkRouter()

    static func == (lhs: BlockView, rhs: BlockView) -> Bool {
        lhs.block == rhs.block
            && lhs.isLatestCanvas == rhs.isLatestCanvas
            && lhs.isStreamingTail == rhs.isStreamingTail
            && lhs.isThinkingTail == rhs.isThinkingTail
            && lhs.remoteLinkLabel == rhs.remoteLinkLabel
            && lhs.allowsLoader == rhs.allowsLoader
            && lhs.controls.isCopied == rhs.controls.isCopied
            && lhs.editMenuCanMutate == rhs.editMenuCanMutate
            && lhs.fileControls.revision == rhs.fileControls.revision
            && lhs.fileControls.canMutate == rhs.fileControls.canMutate
    }

    private var editMenuCanMutate: Bool? {
        if block.scheduleName != nil { nil }
        else if case .userText(let text, _) = block.kind, UserInteractionResponse.parse(text) != nil { nil }
        else if case .userText = block.kind { controls.canMutate } else { nil }
    }

    @ViewBuilder
    var body: some View {
        switch block.kind {
        case .userText(let s, let atts):
            if let response = UserInteractionResponse.parse(s) {
                HStack {
                    Spacer(minLength: 40)
                    InteractionResponseBubble(response: response)
                }
            } else if let name = block.scheduleName {
                userScheduleBubble(name, createdAt: block.createdAt)
            } else {
                userTextBubble(s, attachments: atts, createdAt: block.createdAt)
            }
        case .userSkill(let invocation, let atts):
            if let name = block.scheduleName {
                userScheduleBubble(name, createdAt: block.createdAt)
            } else {
                userSkillBubble(invocation, attachments: atts, createdAt: block.createdAt)
            }
        case .agentContent(let item):
            agentContentBubble([item])
        case .agentImages(let files):
            agentImages(files)
        case let .thinking(trace):
            ThinkingRow(
                trace: trace,
                sourceInvocations: block.sourceInvocations,
                changedSkills: block.changedSkills,
                blockID: block.id,
                startedAt: block.createdAt,
                isLive: isThinkingTail,
                linkLabel: remoteLinkLabel,
                allowsLoader: allowsLoader
            )
            .padding(.horizontal, 4)
        case .contextCompaction:
            contextCompactionDivider
        case .serviceControl, .responseFooter:
            EmptyView()
        }
    }

    private var contextCompactionDivider: some View {
        TranscriptStatusDivider(
            label: Text("Context compacted", comment: "Divider shown in a conversation where earlier model context was summarized."),
            systemImage: "arrow.down.right.and.arrow.up.left",
            accessibilityIdentifier: A11yID.ConversationControls.Message.contextCompaction
        )
    }

    private func userScheduleBubble(_ name: String, createdAt: Date) -> some View {
        let bubble = ScheduleBubble(name: name)
        return HStack {
            Spacer(minLength: 40)
            bubble
                .contextMenuPreviewShape()
                .contextMenu {
                    Section(Self.timestampFormatter.string(from: createdAt)) {
                        Button {
                            controls.onCopy(bubble.title)
                        } label: {
                            Label(L10n.string("Copy", comment: "Context menu action on a sent message that copies its text to the clipboard."), systemImage: "doc.on.doc")
                        }
                    }
                } preview: {
                    MessageContextMenuPreview(title: nil, text: bubble.title, attachments: [])
                }
        }
        .accessibilityElement(children: .combine)
        .accessibilityIdentifier(A11yID.ConversationControls.Message.user)
    }

    private func userTextBubble(_ text: String, attachments: [FileItem], createdAt: Date) -> some View {
        HStack {
            Spacer(minLength: 40)
            UserBubble(
                text: text,
                attachments: attachments,
                sourcePrefix: "block:\(block.id.uuidString)",
                onOpenAttachment: onOpenAttachment
            )
                .contentShape(.contextMenuPreview, RoundedRectangle(cornerRadius: Theme.Radius.xl, style: .continuous))
                .contextMenu {
                    Section(Self.timestampFormatter.string(from: createdAt)) {
                        Button {
                            controls.onCopy(text)
                        } label: {
                            Label(L10n.string("Copy", comment: "Context menu action on a sent message that copies its text to the clipboard."), systemImage: "doc.on.doc")
                        }
                        if controls.canMutate {
                            Button {
                                controls.onEdit()
                            } label: {
                                Label(L10n.string("Edit message", comment: "Context menu action on a sent message that loads its text back into the composer to edit and regenerate the reply."), systemImage: "pencil")
                            }
                        }
                    }
                } preview: {
                    MessageContextMenuPreview(
                        title: nil,
                        text: text,
                        attachments: attachments
                    )
                }
        }
        .accessibilityElement(children: .combine)
        .accessibilityIdentifier(A11yID.ConversationControls.Message.user)
    }

    private func userSkillBubble(
        _ invocation: UserSkillInvocation,
        attachments: [FileItem],
        createdAt: Date
    ) -> some View {
        HStack {
            Spacer(minLength: 40)
            UserSkillBubble(
                invocation: invocation,
                attachments: attachments,
                sourcePrefix: "block:\(block.id.uuidString)",
                onOpenAttachment: onOpenAttachment,
                onOpenSkill: onOpenSkill
            )
            .contextMenuPreviewShape()
            .contextMenu {
                Section(Self.timestampFormatter.string(from: createdAt)) {
                    Button {
                        controls.onCopy(invocation.displayTitle)
                    } label: {
                        Label(L10n.string("Copy", comment: "Context menu action on a sent message that copies its text to the clipboard."), systemImage: "doc.on.doc")
                    }
                }
            } preview: {
                MessageContextMenuPreview(
                    title: invocation.skill.owner == .system ? invocation.displayTitle : "/\(invocation.skill.displayName)",
                    text: invocation.argument,
                    attachments: attachments
                )
            }
        }
        .accessibilityElement(children: .contain)
    }

    private static let timestampFormatter: DateFormatter = {
        let f = DateFormatter()
        f.doesRelativeDateFormatting = true
        f.dateStyle = .medium
        f.timeStyle = .short
        return f
    }()

    @ViewBuilder
    private func agentContentBubble(_ items: [ContentItem]) -> some View {
        if !items.isEmpty {
            VStack(alignment: .leading, spacing: 4) {
                ForEach(Array(items.enumerated()), id: \.offset) { index, item in
                    switch item {
                    case let .text(text), let .progress(text):
                        if !text.isEmpty {
                            agentText(text, index: index)
                                .font(Theme.Fonts.bodyMd)
                                .foregroundStyle(Theme.Colors.onSurface)
                                .padding(.horizontal, 4)
                                .frame(maxWidth: .infinity, alignment: .leading)
                                .textSelection(.enabled)
                        }
                    case .serviceControl:
                        EmptyView()
                    case let .serviceInspector(link):
                        ServiceInspectorRow(
                            link: link,
                            conversationID: conversationID,
                            rowID: block.id,
                            pageMount: browserPageMount
                        )
                            .padding(.horizontal, 4)
                    case let .shoveler(shoveler):
                        ShovelerView(
                            shoveler: shoveler,
                            accessibilityPrefix: A11yID.ConversationControls.Message.shoveler(block.id.uuidString),
                            onOpenFile: onOpenAttachment
                        )
                    case let .video(video):
                        VideoWidgetView(video: video)
                            .padding(.horizontal, 4)
                    case let .image(image):
                        ImageWidgetView(image: image)
                            .padding(.horizontal, 4)
                    case let .artifact(file):
                        if file.exists {
                            let sourceID = "block:\(block.id.uuidString):\(index):\(file.id)"
                            Group {
                                if file.kind == .html && isLatestCanvas {
                                    InlineCanvasCard(file: file, rowID: block.id)
                                } else {
                                    fileRow(file, sourceID: sourceID)
                                }
                            }
                            .padding(.horizontal, 4)
                            .contextMenuPreviewShape()
                            .contextMenu {
                                FileContextMenu(file: file, canMutate: fileControls.canMutate) {
                                    fileControls.onRename(file)
                                } onDelete: {
                                    fileControls.onDelete(file)
                                }
                            } preview: {
                                FileContextMenuPreview(file: file)
                            }
                        } else {
                            ConversationFileRow(file: file)
                                .padding(.horizontal, 4)
                                .accessibilityElement(children: .ignore)
                                .accessibilityLabel(String(
                                    format: L10n.string("Deleted file: %@"),
                                    file.userFacingName
                                ))
                                .accessibilityIdentifier(A11yID.ConversationControls.Message.file(file.id))
                        }
                    case let .skill(skill):
                        if skill.owner != .system {
                            ConversationSkillRow(
                                skill: skill,
                                accessibilityIdentifier: A11yID.ConversationControls.Message.skillResult(skill.id, blockID: block.id)
                            )
                        }
                    }
                }
            }
            .animation(Theme.Animation.standard, value: isStreamingTail)
        }
    }

    private func agentImages(_ files: [FileItem]) -> some View {
        AttachmentGrid(count: files.count, alignment: .leading) { offset in
            let file = files[offset]
            AttachmentThumb(
                attachment: file,
                sourceID: "block:\(block.id.uuidString):\(offset):\(file.id)",
                onOpen: onOpenAttachment
            )
            .accessibilityLabel(file.userFacingAccessibilityLabel)
            .accessibilityIdentifier(A11yID.ConversationControls.Message.file(file.id))
            .contextMenuPreviewShape()
            .contextMenu {
                FileContextMenu(file: file, canMutate: fileControls.canMutate) {
                    fileControls.onRename(file)
                } onDelete: {
                    fileControls.onDelete(file)
                }
            } preview: {
                FileContextMenuPreview(file: file)
            }
        }
        .padding(.horizontal, 4)
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    private func fileRow(_ file: FileItem, sourceID: String) -> some View {
        Button { onOpenAttachment(file) } label: {
            ConversationFileRow(file: file, previewSourceID: sourceID)
        }
        .buttonStyle(OxPressedSurfaceButtonStyle())
        .modifier(ConversationInteractiveRowSurface())
        .accessibilityLabel(file.userFacingAccessibilityLabel)
        .accessibilityIdentifier(A11yID.ConversationControls.Message.file(file.id))
    }

    private func agentText(_ text: String, index: Int) -> some View {
        StreamingMarkdownText(source: text, accessibilityIdentifier: "message.\(block.id).item.\(index)", isStreaming: isStreamingTail)
            .environment(\.conversationLinkHandler, links.routing(onOpenLink))
            .accessibilityIdentifier(A11yID.ConversationControls.Message.agent)
    }

}

struct ResponseFooterBlockView: View, Equatable {
    let id: UUID
    let text: String
    let controls: MessageControls

    static func == (lhs: ResponseFooterBlockView, rhs: ResponseFooterBlockView) -> Bool {
        lhs.id == rhs.id
            && lhs.text == rhs.text
            && lhs.controls.isCopied == rhs.controls.isCopied
            && lhs.controls.canBranch == rhs.controls.canBranch
    }

    var body: some View {
        HStack(spacing: 1) {
            iconButton(
                systemName: controls.isCopied ? "checkmark" : "doc.on.doc",
                label: A11yLabel.copyMessage,
                id: actionIdentifier(A11yID.ConversationControls.Message.copy)
            ) {
                controls.onCopy(shareText)
            }
            ShareLink(item: shareText) {
                controlIcon(systemName: "square.and.arrow.up")
            }
            .buttonStyle(OxPressedSurfaceButtonStyle())
            .accessibilityLabel(A11yLabel.shareMessage)
            .accessibilityIdentifier(actionIdentifier(A11yID.ConversationControls.Message.share))
            if controls.canBranch {
                iconButton(
                    systemName: "arrow.triangle.branch",
                    label: A11yLabel.branchMessage,
                    id: actionIdentifier(A11yID.ConversationControls.Message.branch)
                ) {
                    controls.onBranch()
                }
                iconButton(
                    systemName: "arrow.clockwise",
                    label: A11yLabel.retryMessage,
                    id: actionIdentifier(A11yID.ConversationControls.Message.retry)
                ) {
                    controls.onRetry()
                }
            }
        }
        .padding(.horizontal, 4)
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    private var shareText: String {
        text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            ? L10n.string("Response has no text content.")
            : text
    }

    private func actionIdentifier(_ action: String) -> String {
        "\(action).\(id.uuidString)"
    }

    private func iconButton(
        systemName: String,
        label: String,
        id: String,
        action: @escaping () -> Void
    ) -> some View {
        Button(action: action) {
            controlIcon(systemName: systemName)
        }
        .buttonStyle(OxPressedSurfaceButtonStyle())
        .accessibilityLabel(label)
        .accessibilityIdentifier(id)
    }

    private func controlIcon(systemName: String) -> some View {
        Image(systemName: systemName)
            .font(.system(size: 13, weight: .medium))
            .foregroundStyle(Theme.Colors.onSurfaceMuted)
            .frame(width: 18, height: 28)
            .frame(width: 28, height: Theme.Size.minimumTouchTarget, alignment: .leading)
            .contentShape(Rectangle())
    }
}

struct FollowIntentList: View {
    let intents: [FollowIntent]
    let onSelect: (FollowIntent) -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            ForEach(Array(intents.enumerated()), id: \.element.id) { index, intent in
                if index > 0 {
                    Divider()
                }
                Button { onSelect(intent) } label: {
                    HStack(spacing: Theme.Spacing.md) {
                        Image(systemName: "arrow.turn.down.right")
                            .font(.system(size: 15, weight: .medium))
                            .foregroundStyle(Theme.Colors.onSurfaceMuted)
                        Text(verbatim: intent.label)
                            .font(Theme.Fonts.bodyMd)
                            .foregroundStyle(Theme.Colors.onSurface)
                            .multilineTextAlignment(.leading)
                            .frame(maxWidth: .infinity, alignment: .leading)
                    }
                    .padding(.vertical, Theme.Spacing.md)
                    .frame(minHeight: Theme.Size.minimumTouchTarget)
                    .contentShape(Rectangle())
                }
                .buttonStyle(OxPressedSurfaceButtonStyle())
                .accessibilityIdentifier(A11yID.ConversationControls.followIntent)
            }
        }
        .padding(.horizontal, 4)
    }
}

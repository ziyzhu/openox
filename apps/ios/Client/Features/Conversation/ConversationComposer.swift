import Foundation
import Observation
import SwiftUI
import UIKit
import UniformTypeIdentifiers

nonisolated struct PastedComposerImage: Sendable {
    enum Content: Sendable {
        case data(Data)
        case image(UIImage)
    }

    let content: Content
    let suggestedName: String
}

private struct ComposerTextViewInstaller: UIViewRepresentable {
    let textViewReference: ComposerTextViewReference
    let onHeightChange: (CGFloat) -> Void

    func makeCoordinator() -> Coordinator {
        Coordinator(
            textViewReference: textViewReference,
            onHeightChange: onHeightChange
        )
    }

    func makeUIView(context: Context) -> ProbeView {
        let view = ProbeView()
        view.install = { [weak view, weak coordinator = context.coordinator] in
            guard let view else { return }
            coordinator?.install(from: view)
        }
        return view
    }

    func updateUIView(_ view: ProbeView, context: Context) {
        context.coordinator.onHeightChange = onHeightChange
        context.coordinator.scheduleHeightUpdate()
        view.scheduleInstallation()
    }

    final class ProbeView: UIView {
        var install: (() -> Void)?

        override func didMoveToWindow() {
            super.didMoveToWindow()
            scheduleInstallation()
        }

        override func layoutSubviews() {
            super.layoutSubviews()
            scheduleInstallation()
        }

        func scheduleInstallation() {
            DispatchQueue.main.async { [weak self] in self?.install?() }
        }
    }

    @MainActor
    final class Coordinator: NSObject, UITextPasteDelegate {
        private let textViewReference: ComposerTextViewReference
        var onHeightChange: (CGFloat) -> Void
        weak var installedTextView: UITextView?
        private var heightUpdateScheduled = false

        init(
            textViewReference: ComposerTextViewReference,
            onHeightChange: @escaping (CGFloat) -> Void
        ) {
            self.textViewReference = textViewReference
            self.onHeightChange = onHeightChange
        }

        func install(from probe: UIView) {
            guard let window = probe.window else { return }
            let targetFrame = probe.convert(probe.bounds, to: window)
            let textView = textViews(in: window)
                .filter { !$0.isHidden && $0.alpha > 0 }
                .min { frameDistance($0.convert($0.bounds, to: window), targetFrame)
                    < frameDistance($1.convert($1.bounds, to: window), targetFrame) }
            guard let textView,
                  frameDistance(textView.convert(textView.bounds, to: window), targetFrame) < 2 else { return }
            if installedTextView !== textView {
                if let installedTextView {
                    installedTextView.pasteDelegate = nil
                    NotificationCenter.default.removeObserver(
                        self,
                        name: UITextView.textDidChangeNotification,
                        object: installedTextView
                    )
                }
                installedTextView = textView
                textViewReference.textView = textView
                NotificationCenter.default.addObserver(
                    self,
                    selector: #selector(textDidChange),
                    name: UITextView.textDidChangeNotification,
                    object: textView
                )
            }
            textView.pasteDelegate = self
            scheduleHeightUpdate()
        }

        func scheduleHeightUpdate() {
            guard !heightUpdateScheduled else { return }
            heightUpdateScheduled = true
            DispatchQueue.main.async { [weak self] in
                guard let self else { return }
                heightUpdateScheduled = false
                updateHeight()
            }
        }

        @objc private func textDidChange(_: Notification) {
            scheduleHeightUpdate()
        }

        private func updateHeight() {
            guard let textView = installedTextView,
                  textView.bounds.width > 0 else { return }
            let fittedHeight = textView.sizeThatFits(CGSize(
                width: textView.bounds.width,
                height: .greatestFiniteMagnitude
            )).height
            let lineHeight = textView.font?.lineHeight ?? 22
            let textInsets = textView.textContainerInset.top + textView.textContainerInset.bottom
            let minimumHeight = max(40, lineHeight + textInsets)
            let maximumHeight = minimumHeight + lineHeight * 5
            let clampedHeight = min(max(fittedHeight, minimumHeight), maximumHeight)
            let scale = textView.window?.screen.scale ?? 1
            onHeightChange(ceil(clampedHeight * scale) / scale)
        }

        func textPasteConfigurationSupporting(
            _ textPasteConfigurationSupporting: any UITextPasteConfigurationSupporting,
            combineItemAttributedStrings itemStrings: [NSAttributedString],
            for textRange: UITextRange
        ) -> NSAttributedString {
            guard !UIPasteboard.general.hasImages else {
                let combined = NSMutableAttributedString()
                itemStrings.forEach(combined.append)
                return combined
            }
            return NSAttributedString(string: itemStrings.map(\.string).joined())
        }

        private func textViews(in view: UIView) -> [UITextView] {
            let current = (view as? UITextView).map { [$0] } ?? []
            return current + view.subviews.flatMap(textViews)
        }

        private func frameDistance(_ lhs: CGRect, _ rhs: CGRect) -> CGFloat {
            abs(lhs.midX - rhs.midX)
                + abs(lhs.midY - rhs.midY)
                + abs(lhs.width - rhs.width)
        }
    }
}

@MainActor
private final class ComposerTextViewReference {
    weak var textView: UITextView?

    var hasMarkedText: Bool {
        textView?.markedTextRange != nil
    }
}

struct ConversationComposer: View, Equatable {
    static let surfaceSpacing = Theme.Spacing.md
    static let restingVerticalOffset = Theme.Spacing.md
    private static let topStripSurfaceInset = max(
        0,
        (Theme.Size.minimumTouchTarget - Theme.Size.chipHeight) / 2
    )
    private static let topStripSpacing = surfaceSpacing - topStripSurfaceInset
    static let floatingTopStripClearance = Theme.Size.minimumTouchTarget + topStripSpacing

    static func firstSurfaceTopOffset(
        isResting: Bool,
        showsTopStrip: Bool,
        floatsTopStrip: Bool
    ) -> CGFloat {
        let restingOffset = isResting ? restingVerticalOffset : 0
        let surfaceTouchInset = showsTopStrip ? topStripSurfaceInset : 0
        let floatingOffset = floatsTopStrip ? -floatingTopStripClearance : 0
        return Theme.Spacing.sm + restingOffset + surfaceTouchInset + floatingOffset
    }

    private struct ImportMemoryOpportunity: Equatable {
        let sessionID: UUID
        let isEligible: Bool
    }

    @Bindable var composer: ConversationComposerModel
    let isEditingMessage: Bool
    @Binding var editDraft: AttributedString
    let speech: ConversationSpeechInput
    let attachedServices: [Service]
    let conversationFiles: [FileItem]
    var children: [ChildConversationSnapshot] = []
    var repositories: [RemoteGitRepository] = []
    var onOpenRepository: (String) -> Void = { _ in }
    var onOpenChild: (UUID) -> Void = { _ in }
    var onDeleteChild: (UUID) -> Void = { _ in }
    var backgroundExecutions: BackgroundExecutions?
    let fieldFocused: FocusState<Bool>.Binding
    let isFieldFocused: Bool
    let sessionID: UUID
    let isConversationEmpty: Bool
    let isTemporary: Bool
    let isBusy: Bool
    let floatsTopStrip: Bool
    let isEmbedded: Bool
    let iconButtonSize: CGFloat
    let composerButtonSize: CGFloat
    let onOpenAttachment: (FileItem) -> Void
    let onPasteImages: ([PastedComposerImage]) -> Void
    let onOpenService: (Service) -> Void
    let onRemoveService: (Service) -> Void
    let onAttachmentChoice: (AttachmentChoice) -> Void
    let onServices: () -> Void
    let onSubmitSkill: (Skill, String) -> Void
    let onPreparationIntent: (Bool) -> Void
    let onCancelEdit: () -> Void
    let onSend: () -> Void
    let onStop: () -> Void
    let onSpeechBegin: (ConversationSpeechInput.Trigger) -> Void
    var serviceScrollProgress: CGFloat? = nil
    var onInputFrameChange: (CGRect) -> Void = { _ in }

    private let textLineFragmentPadding: CGFloat = 5
    private let textEditorVerticalInset: CGFloat = 9
    private let textEditorOpticalOffset: CGFloat = 1

    @State private var composerTextEditorHeight: CGFloat = 40
    @State private var serviceScrollPosition = ScrollPosition(edge: .leading)
    @State private var serviceScrollExtent: CGFloat = 0
    @State private var composerSelection = AttributedTextSelection()
    @State private var textViewReference = ComposerTextViewReference()
    @State private var editorDraftID: UUID?
    @State private var hasShownImportMemory = false
    @State private var speechLayout: SpeechLayout?
    @State private var appState = AppStateStore.shared
    private var importMemoryIntentDisplays: Int { appState.value.memoryIntentDisplays }

    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    static func == (lhs: ConversationComposer, rhs: ConversationComposer) -> Bool {
        lhs.composer === rhs.composer
            && lhs.speech === rhs.speech
            && lhs.isEditingMessage == rhs.isEditingMessage
            && lhs.editDraft == rhs.editDraft
            && lhs.attachedServices.count == rhs.attachedServices.count
            && zip(lhs.attachedServices, rhs.attachedServices).allSatisfy { $0 === $1 }
            && lhs.conversationFiles == rhs.conversationFiles
            && lhs.children == rhs.children
            && lhs.repositories == rhs.repositories
            && lhs.isFieldFocused == rhs.isFieldFocused
            && lhs.sessionID == rhs.sessionID
            && lhs.isConversationEmpty == rhs.isConversationEmpty
            && lhs.isTemporary == rhs.isTemporary
            && lhs.isBusy == rhs.isBusy
            && lhs.floatsTopStrip == rhs.floatsTopStrip
            && lhs.isEmbedded == rhs.isEmbedded
            && lhs.iconButtonSize == rhs.iconButtonSize
            && lhs.composerButtonSize == rhs.composerButtonSize
            && lhs.serviceScrollProgress == rhs.serviceScrollProgress
    }

    private var empty: Bool {
        isEditingMessage ? inputText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty : composer.isEmpty
    }

    private var canSubmit: Bool {
        isEditingMessage ? !empty : composer.canSubmit
    }

    private var inputText: String {
        isEditingMessage ? String(editDraft.characters) : composer.draft
    }

    private var inputAccessibilityValue: Text {
        if !inputText.isEmpty { return Text(verbatim: inputText) }
        if isEditingMessage { return Text("Edit message") }
        return Text("Ask something or enter a URL")
    }

    private var trailingControlSize: CGFloat {
        max(composerButtonSize + 10, Theme.Size.minimumTouchTarget)
    }

    private var trailingControlsWidth: CGFloat {
        let count = (showsSpeechControl ? 1 : 0) + (trailingControlState == .hidden ? 0 : 1)
        return count == 0 ? Theme.Spacing.lg : CGFloat(count) * trailingControlSize + 2
    }

    private var showsSpeechTranscript: Bool {
        speech.isPresented && !(speech.transcript.isEmpty && composer.draft.isEmpty)
    }

    var body: some View {
        inputBar
            .disabled(composer.isPublishing)
            .background(ComposerKeyboardDiagnostics(conversationID: sessionID))
            .excludesCompactPageSwitch(includingAreaBelow: true)
            .onChange(of: canSubmit && (isEditingMessage || composer.websiteURL == nil), initial: true) { _, needsModel in
                onPreparationIntent(needsModel)
            }
            .onChange(of: composer.draft) { previous, current in
                guard previous.first != "/", current.first == "/" else { return }
                Skills.shared.refresh()
            }
            .onChange(of: importMemoryOpportunity, initial: true) { previous, opportunity in
                if previous.sessionID != opportunity.sessionID { hasShownImportMemory = false }
                guard opportunity.isEligible, !hasShownImportMemory, importMemoryIntentDisplays < 3 else { return }
                hasShownImportMemory = true
                do { try appState.update { $0.memoryIntentDisplays = min(3, $0.memoryIntentDisplays + 1) } }
                catch { Log.app.error("ConversationComposer.starterCount save failed", error: error) }
                Log.ui.info("ConversationComposer.importMemoryIntent shown conversation=\(sessionID) display=\(importMemoryIntentDisplays)")
            }
            .onChange(of: speech.isPresented) { _, isPresented in
                if !isPresented { speechLayout = nil }
            }
            .onDisappear { hasShownImportMemory = false }
    }

    @ViewBuilder
    private var draftAttachmentStrip: some View {
        if !composer.draftAttachments.isEmpty {
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 8) {
                    ForEach(composer.draftAttachments) { item in
                        if case .importing(let pending) = item {
                            PendingAttachmentChip(pending: pending) {
                                composer.removeDraftAttachment(item)
                            }
                        } else if let attachment = item.file {
                            let sourceID = "composer:\(sessionID.uuidString):\(composer.draftID.uuidString):\(attachment.id)"
                            DraftAttachmentChip(
                                attachment: attachment,
                                sourceID: sourceID,
                                onOpen: { onOpenAttachment(attachment) }
                            ) {
                                composer.removeDraftAttachment(item)
                            }
                        }
                    }
                }
                .padding(.leading, Theme.Spacing.sm)
                .padding(.top, Theme.Spacing.sm)
                .padding(.bottom, draftAttachmentBottomPadding)
            }
            .excludesCompactPageSwitch()
        }
    }

    private var draftAttachmentBottomPadding: CGFloat {
        6
    }

    @ViewBuilder
    private var composerDraftStrip: some View {
        if !isEditingMessage, !composer.draftAttachments.isEmpty {
            draftAttachmentStrip
        }
    }

    private enum LayoutState {
        case resting
        case active
    }

    private struct SpeechLayout {
        let layoutState: LayoutState
        let trailingControl: TrailingControl
    }

    private var layoutState: LayoutState {
        if speech.isPresented, let speechLayout { return speechLayout.layoutState }
        return isEmbedded || isFieldFocused || !empty ? .active : .resting
    }

    private var isResting: Bool {
        layoutState == .resting
    }

    private var horizontalSpacing: CGFloat {
        isResting ? Theme.Spacing.sm : Theme.Spacing.md
    }

    private var inputBar: some View {
        RestingComposerLayout(isResting: isResting, barInset: horizontalSpacing) {
            composerCluster
                .offset(y: isResting ? Self.restingVerticalOffset : 0)
        }
        .padding(.horizontal, horizontalSpacing)
        .padding(.top, inputBarTopSpacing)
        .padding(.bottom, Theme.Spacing.sm)
        .background(alignment: .bottom) {
            if colorScheme == .light && isFieldFocused {
                LinearGradient(
                    colors: [
                        Theme.Colors.conversationSurface.color(for: colorScheme).opacity(0),
                        Color(uiColor: .systemBackground)
                    ],
                    startPoint: .top,
                    endPoint: .bottom
                )
                .frame(height: Theme.Spacing.lg)
            }
        }
        .animation(reduceMotion ? nil : Theme.Animation.standard, value: isResting)
    }

    private var inputBarTopSpacing: CGFloat {
        guard isEmbedded else { return Theme.Spacing.sm }
        return showsTopStrip ? Self.topStripSpacing : Self.surfaceSpacing
    }

    private var composerCluster: some View {
        VStack(alignment: .leading, spacing: Self.topStripSpacing) {
            if showsTopStrip && !floatsTopStrip {
                composerTopStrip
                    .transition(.opacity.animation(Theme.Animation.quick))
            }

            VStack(alignment: .leading, spacing: 0) {
                composerDraftStrip
                importMemoryStrip
                if showsSpeechTranscript {
                    HoldToTalkTranscript(
                        draft: composer.draft,
                        separator: composer.dictationSeparator(before: speech.transcript),
                        transcript: speech.transcript
                    )
                        .padding(.horizontal, Theme.Spacing.lg)
                        .padding(.top, Theme.Spacing.md)
                        .transition(.opacity)
                }
                composerRow
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .clipShape(composerShape)
            .background {
                Color.clear
                    .glassEffect(composerGlass, in: composerShape)
                    .id(colorScheme)
            }
            .onGeometryChange(for: CGRect.self) { $0.frame(in: .global) } action: { speech.composerFrame = $0 }
        }
        .animation(
            reduceMotion ? nil : .spring(duration: 0.28, bounce: 0),
            value: speech.isPresented
        )
        .animation(
            reduceMotion ? nil : .spring(duration: 0.28, bounce: 0),
            value: showsSpeechTranscript
        )
        .overlay(alignment: .topLeading) {
            if showsTopStrip && floatsTopStrip {
                composerTopStrip
                    .offset(y: -Self.floatingTopStripClearance)
                    .transition(.opacity.animation(Theme.Animation.quick))
            }
        }
        .overlay(alignment: .top) {
            if speech.isPresented {
                Color.clear
                    .frame(height: 0)
                    .overlay(alignment: .bottom) {
                        HoldToTalkStatus(speech: speech)
                            .fixedSize()
                            .padding(.bottom, Theme.Spacing.sm + (showsTopStrip && floatsTopStrip ? Self.floatingTopStripClearance : 0))
                    }
                    .transition(.opacity)
            }
        }
        .animation(reduceMotion ? nil : Theme.Animation.standard, value: showsTopStrip)
    }

    private var composerGlass: Glass {
        speech.selection == .cancel ? .regular.tint(Theme.Colors.error.color(for: colorScheme).opacity(0.18)) : .regular
    }

    private var composerShape: RoundedRectangle {
        RoundedRectangle(cornerRadius: Theme.Radius.xl, style: .continuous)
    }

    private var showsTopStrip: Bool {
        isEditingMessage || !conversationFiles.isEmpty || !attachedServices.isEmpty || !children.isEmpty || !repositories.isEmpty
            || backgroundExecutions?.activeJobs.isEmpty == false
    }

    private var showsDefaultIntents: Bool {
        !isEditingMessage
            && composer.draft.isEmpty
            && composer.draftAttachments.isEmpty
            && isConversationEmpty
            && !isBusy
            && attachedServices.isEmpty
            && conversationFiles.isEmpty
    }

    private var importMemoryOpportunity: ImportMemoryOpportunity {
        ImportMemoryOpportunity(sessionID: sessionID, isEligible: showsDefaultIntents && !isTemporary)
    }

    private var showsImportMemoryIntent: Bool {
        importMemoryOpportunity.isEligible
            && (hasShownImportMemory || importMemoryIntentDisplays < 3)
    }

    @ViewBuilder
    private var importMemoryStrip: some View {
        if showsImportMemoryIntent {
            importMemoryButton
                .padding(.horizontal, Theme.Spacing.md)
                .padding(.top, Theme.Spacing.xs)
                .excludesCompactPageSwitch()
        }
    }

    private var importMemoryButton: some View {
        Button {
            Task { @MainActor in
                await Skills.shared.waitUntilCurrent()
                guard let skill = Skills.shared.skill(named: "onboard"), skill.owner == .system else {
                    Log.ui.error("ConversationComposer.importMemoryIntent unavailable conversation=\(sessionID)")
                    return
                }
                Log.ui.info("ConversationComposer.importMemoryIntent send conversation=\(sessionID)")
                onSubmitSkill(skill, String(localized: "Import memory to Ox"))
            }
        } label: {
            Text("Import memory to Ox")
                .font(Theme.Fonts.labelMd)
                .foregroundStyle(Theme.Colors.onSurfaceMuted)
                .lineLimit(1)
                .padding(.horizontal, Theme.Spacing.md)
                .frame(height: Theme.Size.chipHeight)
                .overlay {
                    Capsule().strokeBorder(Theme.Colors.onSurfaceMuted.opacity(0.4), lineWidth: 1)
                }
                .contentShape(Capsule())
        }
        .buttonStyle(OxPressedSurfaceButtonStyle())
        .minimumTouchTarget()
        .accessibilityIdentifier(A11yID.ConversationControls.importMemory)
    }

    private var filesAccessibilityLabel: String {
        String(localized: "\(conversationFiles.count) files")
    }

    private var filesButton: some View {
        Menu {
            ForEach(conversationFiles) { file in
                Button {
                    Log.ui.info("ConversationComposer.fileSelect conversation=\(sessionID) filename=\(file.fileName)")
                    onOpenAttachment(file)
                } label: {
                    Label(
                        file.userFacingName,
                        systemImage: fileSystemImage(file)
                    )
                }
                .accessibilityIdentifier(A11yID.ConversationControls.FileItem.item(file.id))
            }
        } label: {
            HStack(spacing: 6) {
                Text("Files")
                Text(conversationFiles.count, format: .number)
                    .font(Theme.Fonts.captionMd.monospacedDigit())
                    .padding(.horizontal, 6)
                    .frame(minWidth: 20)
                    .frame(height: Theme.Size.chipHeight - 12)
                    .background(Theme.Colors.onSurface.opacity(0.10), in: Capsule())
                    .accessibilityHidden(true)
            }
            .font(Theme.Fonts.labelMd)
            .foregroundStyle(Theme.Colors.onSurface)
            .padding(.leading, Theme.Spacing.md)
            .padding(.trailing, 6)
            .frame(height: Theme.Size.chipHeight)
            .contentShape(Capsule())
        }
        .buttonStyle(.plain)
        .glassEffect(.regular.interactive(), in: Capsule())
        .minimumTouchTarget()
        .accessibilityLabel(Text(verbatim: filesAccessibilityLabel))
        .accessibilityIdentifier(A11yID.ConversationControls.FileItem.open)
    }

    private func fileSystemImage(_ file: FileItem) -> String {
        file.kind == .html ? "sparkles.rectangle.stack" : FileCardFormat(file: file).symbol
    }

    private var composerTopStrip: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            GlassEffectContainer(spacing: Theme.Spacing.sm) {
                HStack(spacing: Theme.Spacing.sm) {
                    if !conversationFiles.isEmpty {
                        filesButton
                    }
                    if !children.isEmpty {
                        ConversationChildrenChip(children: children, onOpen: onOpenChild, onDelete: onDeleteChild)
                    }
                    if let backgroundExecutions, !backgroundExecutions.activeJobs.isEmpty {
                        BackgroundExecutionsChip(executions: backgroundExecutions)
                    }
                    let labels = GitRepositoryLabel.labels(for: repositories)
                    ForEach(repositories, id: \.root) { repository in
                        if let label = labels[repository.root] {
                            GitRepositoryChip(repository: repository, label: label) { onOpenRepository(repository.root) }
                        }
                    }
                    ForEach(attachedServices) { attachedServicePill($0) }
                    if isEditingMessage {
                        editingMessageChip
                    }
                }
            }
        }
        .scrollPosition($serviceScrollPosition)
        .onScrollGeometryChange(for: CGFloat.self) { geometry in
            max(0, geometry.contentSize.width - geometry.containerSize.width)
        } action: { _, extent in
            serviceScrollExtent = extent
            if let progress = serviceScrollProgress { serviceScrollPosition.scrollTo(x: extent * progress) }
        }
        .onChange(of: serviceScrollProgress) { _, progress in
            if let progress { serviceScrollPosition.scrollTo(x: serviceScrollExtent * progress) }
        }
        .scrollClipDisabled()
        .frame(minHeight: Theme.Size.minimumTouchTarget)
        .excludesCompactPageSwitch(includingAreaBelow: true)
        .opacity(speech.isPresented ? 0.4 : 1)
        .allowsHitTesting(!speech.isPresented)
        .accessibilityHidden(speech.isPresented)
    }

    private var editingMessageChip: some View {
        Button {
            onCancelEdit()
        } label: {
            HStack(spacing: 8) {
                Image(systemName: "doc")
                Text("Editing message", comment: "Composer status shown while a previously sent message is being edited.")
                Image(systemName: "xmark")
                    .padding(.leading, 2)
            }
            .font(Theme.Fonts.labelMd)
            .foregroundStyle(Theme.Colors.onSurface)
            .padding(.horizontal, Theme.Spacing.md)
            .frame(height: Theme.Size.chipHeight)
            .contentShape(Capsule())
        }
        .buttonStyle(.plain)
        .glassEffect(.regular.interactive(), in: Capsule())
        .minimumTouchTarget()
        .accessibilityLabel(L10n.string("Cancel editing", comment: "Accessibility label for the button that cancels editing a sent message."))
        .accessibilityIdentifier(A11yID.ConversationControls.cancelEdit)
    }

    private var composerRow: some View {
        ZStack(alignment: .leading) {
            if inputText.isEmpty, !speech.isPresented {
                Group {
                    if isEditingMessage {
                        Text("Edit message", comment: "Placeholder shown while editing a previously sent message.")
                    } else {
                        Text("Ask something or enter a URL")
                    }
                }
                    .font(Theme.Fonts.bodyMd)
                    .foregroundStyle(Color(uiColor: .placeholderText))
                    .lineLimit(1)
                    .padding(.leading, textLineFragmentPadding)
                    .transition(.identity)
                    .allowsHitTesting(false)
                    .accessibilityHidden(true)
            }
            TextEditor(text: attributedDraft, selection: $composerSelection)
                .id(editorDraftID)
                .transition(.identity)
                .onChange(of: composer.draftID) { _, draftID in
                    if !isFieldFocused { editorDraftID = draftID }
                }
                .onChange(of: isFieldFocused) { _, focused in
                    if !focused { editorDraftID = composer.draftID }
                }
                .textEditorStyle(.plain)
                .scrollContentBackground(.hidden)
                .contentMargins(0, for: .scrollContent)
                .frame(height: speech.isPresented ? min(composerTextEditorHeight, 40) : composerTextEditorHeight)
                .padding(.top, -textEditorVerticalInset + textEditorOpticalOffset)
                .padding(.bottom, -textEditorVerticalInset - textEditorOpticalOffset)
                .focused(fieldFocused)
                .opacity(speech.isPresented ? 0 : 1)
                .accessibilityHidden(speech.isPresented)
                .accessibilityIdentifier(A11yID.ConversationControls.input)
                .onGeometryChange(for: CGRect.self) {
                    $0.frame(in: .global).offsetBy(dx: textLineFragmentPadding, dy: 0)
                } action: {
                    onInputFrameChange($0)
                }
                .accessibilityValue(inputAccessibilityValue)
                .accessibilityHint("Tap to type.")
                .font(Theme.Fonts.bodyMd)
                .foregroundStyle(Theme.Colors.onSurface)
                .tint(Theme.Colors.primary.dynamic)
                .background(ComposerTextViewInstaller(
                    textViewReference: textViewReference
                ) { height in
                    guard abs(composerTextEditorHeight - height) > 0.5 else { return }
                    composerTextEditorHeight = height
                })
                .onChange(of: composer.caretEndRequest) { _, _ in
                    composerSelection = AttributedTextSelection(insertionPoint: composer.attributedDraft.endIndex)
                }
        }
        .padding(.vertical, 12)
        .excludesCompactPageSwitch()
        .padding(.leading, iconButtonSize - textLineFragmentPadding)
        .padding(.trailing, trailingControlsWidth)
        .overlay {
            if speech.isPresented {
                HoldToTalkWaveform(speech: speech)
                    .padding(.leading, speech.showsCancel ? iconButtonSize : Theme.Spacing.lg)
                    .padding(.trailing, trailingControlsWidth + Theme.Spacing.sm)
                    .transition(.opacity)
            }
        }
        .overlay(alignment: .bottomLeading) {
            if speech.showsCancel {
                speechCancelButton
                    .padding(.bottom, 1)
                    .transition(.opacity)
            } else if !speech.isPresented {
                attachButton
                    .padding(.bottom, 1)
                    .transition(.opacity)
            }
        }
        .overlay(alignment: .bottomTrailing) {
            HStack(spacing: 0) {
                if showsSpeechControl {
                    speechControl
                        .transition(.opacity.animation(Theme.Animation.quick))
                }
                ZStack {
                    trailingControl
                        .id(trailingControlState)
                        .transition(.opacity.animation(Theme.Animation.quick))
                }
                .opacity(hidesTrailingControl ? 0 : 1)
                .allowsHitTesting(!hidesTrailingControl)
                .accessibilityHidden(hidesTrailingControl)
            }
            .animation(reduceMotion ? nil : Theme.Animation.quick, value: trailingControlState)
            .padding(.bottom, 1)
        }
    }

    private enum TrailingControl: Hashable {
        case send
        case openWebsite
        case stop
        case attaching
        case hidden
    }

    private var hidesTrailingControl: Bool {
        speech.isPresented && !(trailingControlState == .stop && isBusy)
    }

    private var showsSpeechControl: Bool {
        !isEditingMessage && !composer.isImporting
    }

    private var trailingControlState: TrailingControl {
        if speech.isPresented, let speechLayout { return speechLayout.trailingControl }
        if isEditingMessage { return canSubmit ? .send : .hidden }
        if composer.isImporting { return isBusy ? .stop : .attaching }
        if composer.canSubmit { return composer.websiteURL != nil ? .openWebsite : .send }
        if isBusy, !composer.suppressesStopControl { return .stop }
        return .hidden
    }

    @ViewBuilder
    private var trailingControl: some View {
        switch trailingControlState {
        case .send:
            composerButton(systemName: "arrow.up", label: A11yLabel.send, id: A11yID.ConversationControls.send, fill: Theme.Colors.primary, event: .send, action: submit)
        case .openWebsite:
            composerButton(systemName: "globe", label: String(localized: "Open website"), id: A11yID.ConversationControls.openWebsite, action: submit)
        case .stop:
            composerButton(systemName: "stop.fill", label: A11yLabel.stop, id: A11yID.ConversationControls.stop, event: .stop, action: onStop)
        case .attaching:
            CellularAutomatonLoader.small
                .frame(width: composerButtonSize, height: composerButtonSize)
                .padding(.trailing, 6)
                .padding(.vertical, 5)
                .accessibilityLabel("Attaching")
        case .hidden:
            EmptyView()
        }
    }

    private var speechControlFill: Color {
        switch speech.state {
        case .idle: .clear
        case .recording(.hold(.cancel)): Theme.Colors.error.color(for: colorScheme)
        default: Theme.Colors.primary.color(for: colorScheme)
        }
    }

    private var speechControlIcon: String {
        guard speech.state == .recording(.tap) else { return "mic.fill" }
        return speech.destination == .send ? "arrow.up" : "checkmark"
    }

    private var speechCancelButton: some View {
        Button {
            Haptics.impact(.speechCancelled)
            speech.cancel(reason: "cancelButton")
        } label: {
            Image(systemName: "xmark")
                .font(.system(.body, weight: .medium))
                .foregroundStyle(Theme.Colors.onSurface)
                .frame(width: iconButtonSize, height: iconButtonSize)
                .contentShape(Circle())
        }
        .buttonStyle(OxPressedSurfaceButtonStyle())
        .accessibilityLabel(L10n.string("Cancel voice input", comment: "Accessibility label for the button that discards an in-progress voice recording."))
        .accessibilityIdentifier(A11yID.ConversationControls.speechCancel)
    }

    private var speechControl: some View {
        Image(systemName: speechControlIcon)
            .font(.system(.subheadline, weight: .bold))
            .foregroundStyle(speech.isPresented ? Theme.Colors.onPrimary : Theme.Colors.onSurface)
            .frame(width: composerButtonSize, height: composerButtonSize)
            .background(speechControlFill, in: Circle())
            .scaleEffect(!reduceMotion && speech.isRecording ? 1.12 : 1)
            .padding(.leading, 4)
            .padding(.trailing, 6)
            .padding(.vertical, 5)
            .minimumTouchTarget()
            .contentShape(Circle())
            .overlay {
                HoldToTalkArea(
                    canBegin: !composer.isImporting,
                    onPress: {
                        guard !speech.isPresented else {
                            speech.finish()
                            return
                        }
                        beginSpeech(.hold(.send))
                    },
                    onMove: { speech.move(to: $0, distance: $1) },
                    onLift: { speech.lift() },
                    onCancel: { speech.interrupt(reason: "gestureCancelled") }
                )
                .accessibilityHidden(true)
            }
            .accessibilityElement()
            .accessibilityAddTraits(.isButton)
            .accessibilityLabel("Voice input")
            .accessibilityHint("Tap to start, or hold to talk and release to send.")
            .accessibilityIdentifier(A11yID.ConversationControls.speechHold)
            .accessibilityAction {
                if speech.isPresented { speech.finish() } else { beginSpeech(.tap) }
            }
    }

    private func beginSpeech(_ trigger: ConversationSpeechInput.Trigger) {
        speechLayout = SpeechLayout(layoutState: layoutState, trailingControl: trailingControlState)
        onSpeechBegin(trigger)
    }

    private func setMenu(_ visible: Bool) {
        Log.ui.info("ConversationComposer.attachMenu conversation=\(sessionID) visible=\(visible)")
        composer.setAttachmentMenuPresented(visible)
    }

    private var attachmentMenuPresented: Binding<Bool> {
        Binding(
            get: { composer.surface == .attachments },
            set: setMenu
        )
    }

    private var attachButton: some View {
        Button {
            guard !isEditingMessage else { return }
            setMenu(composer.surface != .attachments)
        } label: {
            Image(systemName: "plus")
                .font(.system(.title3, weight: .medium))
                .foregroundStyle(Theme.Colors.onSurface)
                .frame(width: iconButtonSize, height: iconButtonSize)
                .contentShape(Circle())
        }
        .buttonStyle(.plain)
        .disabled(isEditingMessage)
        .accessibilityLabel(A11yLabel.addAttachment)
        .accessibilityIdentifier(A11yID.ConversationControls.attach)
        .popover(
            isPresented: attachmentMenuPresented,
            attachmentAnchor: .rect(.bounds),
            arrowEdge: .bottom
        ) {
            ComposerAttachMenu(
                onChoice: { choice in
                    setMenu(false)
                    DispatchQueue.main.async { onAttachmentChoice(choice) }
                },
                onServices: {
                    setMenu(false)
                    DispatchQueue.main.async(execute: onServices)
                }
            )
            .presentationCompactAdaptation(horizontal: .popover, vertical: .sheet)
            .presentationSizing(.fitted)
        }
    }

    private func attachedServicePill(_ picked: Service) -> some View {
        ServiceChip(
            service: picked,
            title: picked.title,
            onOpen: { onOpenService(picked) },
            fill: Theme.Colors.surfaceSunken,
            surfaceOpacity: 0
        )
        .glassEffect(.regular.interactive(), in: Capsule())
        .minimumTouchTarget()
    }

    private func composerButton(
        systemName: String,
        label: String,
        id: String,
        fill: DynamicColor = Theme.Colors.primary,
        event: Haptics.Event? = nil,
        action: @escaping () -> Void
    ) -> some View {
        Button {
            if let event { Haptics.impact(event) }
            action()
        } label: {
            Image(systemName: systemName)
                .font(.system(.subheadline, weight: .bold))
                .foregroundStyle(Theme.Colors.onPrimary)
                .frame(width: composerButtonSize, height: composerButtonSize)
                .background(fill, in: Circle())
                .padding(.leading, 4)
                .padding(.trailing, 6)
                .padding(.vertical, 5)
                .minimumTouchTarget()
        }
        .buttonStyle(OxPressedSurfaceButtonStyle())
        .accessibilityLabel(label)
        .accessibilityIdentifier(id)
    }

    private func submit() {
        if isEditingMessage {
            onSend()
            return
        }
        guard let invocation = composer.slashInvocation else {
            if composer.websiteURL == nil { composer.delayStopControl() }
            onSend()
            return
        }
        onSubmitSkill(invocation.skill, invocation.argument)
    }

    private var attributedDraft: Binding<AttributedString> {
        if isEditingMessage {
            return Binding(
                get: { editDraft },
                set: { value in
                    if textViewReference.hasMarkedText {
                        editDraft = value
                        return
                    }
                    let text = String(value.characters).replacingOccurrences(of: "\u{FFFC}", with: "")
                    editDraft = AttributedString(text)
                }
            )
        }
        let draftID = composer.draftID
        return Binding(
            get: { composer.attributedDraft },
            set: { value in
                guard composer.draftID == draftID else {
                    Log.ui.info("ConversationComposer.draftWrite stale conversation=\(sessionID) draft=\(draftID) current=\(composer.draftID) chars=\(value.characters.count)")
                    return
                }
                if textViewReference.hasMarkedText {
                    composer.attributedDraft = value
                    return
                }
                let pastedImages = pastedImages(in: value)
                let bridgedDraft = NSAttributedString(value)
                let mutableDraft = NSMutableAttributedString(attributedString: bridgedDraft)
                var embeddedRanges: [NSRange] = []
                bridgedDraft.enumerateAttributes(
                    in: NSRange(location: 0, length: bridgedDraft.length)
                ) { attributes, range, _ in
                    if attributes[.attachment] != nil || attributes[.adaptiveImageGlyph] != nil {
                        embeddedRanges.append(range)
                    }
                }
                for range in embeddedRanges.reversed() {
                    mutableDraft.deleteCharacters(in: range)
                }
                while true {
                    let range = mutableDraft.mutableString.range(of: "\u{FFFC}")
                    guard range.location != NSNotFound else { break }
                    mutableDraft.deleteCharacters(in: range)
                }
                let filteredDraft = AttributedString(mutableDraft)
                let text = String(filteredDraft.characters)
                var draft = filteredDraft
                if composer.draft.first == "/" || text.first == "/" {
                    draft.foregroundColor = nil
                    if let invocation = composer.slashInvocation(in: text),
                       let range = draft.range(of: invocation.command) {
                        draft[range].foregroundColor = Theme.Colors.primary.dynamic
                    }
                }
                composer.attributedDraft = draft
                if !pastedImages.isEmpty {
                    Log.ui.info("ConversationComposer.paste conversation=\(sessionID) images=\(pastedImages.count)")
                    onPasteImages(pastedImages)
                }
            }
        )
    }

    private func pastedImages(in value: AttributedString) -> [PastedComposerImage] {
        let attributed = NSAttributedString(value)
        var images: [(PastedComposerImage.Content, String?)] = []
        attributed.enumerateAttributes(
            in: NSRange(location: 0, length: attributed.length)
        ) { attributes, _, _ in
            if let attachment = attributes[.attachment] as? NSTextAttachment {
                let original = attachment.contents ?? attachment.fileWrapper?.regularFileContents
                let content = attachment.image.map(PastedComposerImage.Content.image)
                    ?? original.map(PastedComposerImage.Content.data)
                if let content {
                    images.append((content, attachment.fileWrapper?.preferredFilename))
                }
            } else if let glyph = attributes[.adaptiveImageGlyph] as? NSAdaptiveImageGlyph {
                let data = glyph.imageContent
                let suffix = NSAdaptiveImageGlyph.contentType.preferredFilenameExtension ?? "heic"
                images.append((.data(data), "Pasted Image.\(suffix)"))
            }
        }
        let resolved = if images.isEmpty, value.characters.contains("\u{FFFC}") {
            (UIPasteboard.general.images ?? []).map { image in
                (PastedComposerImage.Content.image(image), nil as String?)
            }
        } else {
            images
        }
        guard !resolved.isEmpty,
              composer.claimPasteboardChange(UIPasteboard.general.changeCount) else { return [] }
        return resolved.enumerated().map { index, image in
            let fallback = resolved.count == 1 ? "Pasted Image.png" : "Pasted Image \(index + 1).png"
            return PastedComposerImage(content: image.0, suggestedName: image.1 ?? fallback)
        }
    }

}

private struct DraftAttachmentChip: View {
    let attachment: FileItem
    let sourceID: String
    let onOpen: () -> Void
    let onRemove: () -> Void

    var body: some View {
        ComposerAttachmentChip(
            name: attachment.userFacingName,
            accessibilityLabel: attachment.userFacingAccessibilityLabel,
            accessibilityIdentifier: A11yID.ConversationControls.composerAttachment(attachment.id),
            onOpen: onOpen,
            onRemove: onRemove
        ) {
            FileThumbnail(
                attachment: attachment,
                style: .composer,
                previewSourceID: sourceID
            )
        }
    }
}

private struct PendingAttachmentChip: View {
    let pending: ConversationComposerModel.PendingAttachment
    let onRemove: () -> Void

    var body: some View {
        ComposerAttachmentChip(
            name: pending.displayName,
            accessibilityLabel: "Attaching \(pending.displayName)",
            accessibilityIdentifier: A11yID.ConversationControls.composerAttachment(pending.displayName),
            onRemove: onRemove
        ) {
            CellularAutomatonLoader.small
                .frame(width: FileThumbnail.Style.composer.size, height: FileThumbnail.Style.composer.size)
                .background(Theme.Colors.conversationSurface, in: RoundedRectangle(cornerRadius: FileThumbnail.Style.composer.cornerRadius, style: .continuous))
        }
    }
}

private struct ComposerAttachmentChip<Preview: View>: View {
    let name: String
    let accessibilityLabel: String
    let accessibilityIdentifier: String
    var onOpen: (() -> Void)? = nil
    let onRemove: () -> Void
    @ViewBuilder let preview: () -> Preview

    var body: some View {
        ZStack(alignment: .trailing) {
            if let onOpen {
                Button(action: onOpen) { label }
                    .buttonStyle(OxPressedSurfaceButtonStyle())
            } else {
                label
            }

            Button(action: onRemove) {
                Image(systemName: "xmark.circle.fill")
                    .font(.system(size: 16, weight: .semibold))
                    .symbolRenderingMode(.palette)
                    .foregroundStyle(Theme.Colors.onSurfaceMuted, Theme.Colors.surface)
                    .frame(
                        width: Theme.Size.minimumTouchTarget,
                        height: Theme.Size.minimumTouchTarget
                    )
                    .contentShape(Rectangle())
            }
            .buttonStyle(OxPressedSurfaceButtonStyle())
            .accessibilityLabel(A11yLabel.remove(name))
            .accessibilityIdentifier("\(accessibilityIdentifier).remove")
        }
    }

    private var label: some View {
        HStack(spacing: 6) {
            preview()
            Text(name)
                .font(Theme.Fonts.bodySm)
                .foregroundStyle(Theme.Colors.onSurface)
                .lineLimit(1)
                .truncationMode(.middle)
                .layoutPriority(1)
        }
        .padding(.leading, 6)
        .padding(.trailing, Theme.Size.minimumTouchTarget)
        .frame(
            minWidth: 120,
            maxWidth: 240,
            minHeight: Theme.Size.minimumTouchTarget,
            alignment: .leading
        )
        .background(
            Theme.Colors.surfaceSunken,
            in: RoundedRectangle(cornerRadius: Theme.Radius.xl, style: .continuous)
        )
        .contentShape(RoundedRectangle(cornerRadius: Theme.Radius.xl, style: .continuous))
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(accessibilityLabel)
        .accessibilityIdentifier(accessibilityIdentifier)
    }
}

private struct RestingComposerLayout: Layout {
    private static let restingBarFraction: CGFloat = 0.84

    let isResting: Bool
    let barInset: CGFloat

    private func clusterWidth(in width: CGFloat) -> CGFloat {
        guard isResting else { return width }
        return min(width, (width + barInset * 2) * Self.restingBarFraction)
    }

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        guard let cluster = subviews.first else { return .zero }
        guard let width = proposal.width else { return cluster.sizeThatFits(proposal) }
        let size = cluster.sizeThatFits(ProposedViewSize(width: clusterWidth(in: width), height: proposal.height))
        return CGSize(width: width, height: size.height)
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        guard let cluster = subviews.first else { return }
        cluster.place(
            at: CGPoint(x: bounds.midX, y: bounds.maxY),
            anchor: .bottom,
            proposal: ProposedViewSize(width: clusterWidth(in: bounds.width), height: bounds.height)
        )
    }
}

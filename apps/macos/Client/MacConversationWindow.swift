import AppKit
import SwiftUI

@MainActor
final class MacConversationWindow: NSObject, NSWindowDelegate {
    private enum State {
        case closed
        case open(NSWindow)
    }

    private static let frameName = "ai.openox.mac.conversations"
    private static let defaultSize = NSSize(width: 1200, height: 800)

    private let client: OxClient
    private let access: ConnectionAccess
    private var state = State.closed
    private let visibility: MacWindowVisibility

    init(client: OxClient, access: ConnectionAccess, visibility: MacWindowVisibility) {
        self.client = client
        self.access = access
        self.visibility = visibility
    }

    func show() {
        if case .open(let window) = state {
            window.makeKeyAndOrderFront(nil)
            NSApplication.shared.activate()
            return
        }
        let window = NSWindow(
            contentRect: NSRect(origin: .zero, size: Self.defaultSize),
            styleMask: [.titled, .closable, .miniaturizable, .resizable, .fullSizeContentView],
            backing: .buffered,
            defer: false
        )
        window.title = "Ox"
        window.toolbarStyle = .unified
        window.tabbingMode = .disallowed
        window.collectionBehavior.insert(.fullScreenPrimary)
        window.isReleasedWhenClosed = false
        window.contentMinSize = NSSize(width: 600, height: 400)
        window.delegate = self
        let content = NSHostingView(rootView: MacClientRoot(client: client, access: access, visibility: visibility))
        content.sizingOptions = []
        content.sceneBridgingOptions = [.toolbars, .title]
        window.contentView = content
        window.identifier = NSUserInterfaceItemIdentifier("mac-conversation-window")
        let restored = window.setFrameUsingName(Self.frameName)
        let visible = restored && NSScreen.screens.contains { $0.visibleFrame.contains(window.frame) }
        if !visible {
            Log.ui.info("MacConversationWindow.frame reset restored=\(restored)")
            window.setContentSize(Self.defaultSize)
            window.center()
        }
        window.setFrameAutosaveName(Self.frameName)
        state = .open(window)
        NSApplication.shared.setActivationPolicy(.regular)
        window.makeKeyAndOrderFront(nil)
        NSApplication.shared.activate()
        Log.ui.info("MacConversationWindow.open")
        reconcileVisibility()
    }

    func perform(_ command: ClientCommand) {
        show()
        command.post()
    }

    func close() {
        guard case .open(let window) = state else { return }
        dismissSheets()
        window.close()
    }

    func applicationResigned() {
        guard case .open = state else { return }
        reconcileVisibility()
        leave()
    }

    private func leave() {
        let conversations = client.conversations
        conversations.notifyPendingInteractions()
        guard conversations.hasRunningConversation else { return }
        Task {
            guard await NativePermission.notifications.state() == .notDetermined else { return }
            let state = await NativePermission.notifications.request()
            Log.ui.info("MacConversationWindow.notificationPermission state=\(state)")
            conversations.notifyPendingInteractions()
        }
    }

    func dismissSheets() {
        guard case .open(let window) = state else { return }
        var count = 0
        while let sheet = window.attachedSheet {
            window.endSheet(sheet)
            count += 1
        }
        if count > 0 { Log.ui.info("MacConversationWindow.dismissSheets count=\(count)") }
    }

    func windowDidBecomeKey(_ notification: Notification) { reconcileVisibility() }
    func windowDidResignKey(_ notification: Notification) { reconcileVisibility() }
    func windowDidMiniaturize(_ notification: Notification) { reconcileVisibility() }
    func windowDidDeminiaturize(_ notification: Notification) { reconcileVisibility() }
    func windowDidChangeOcclusionState(_ notification: Notification) { reconcileVisibility() }

    private func reconcileVisibility() {
        guard case .open(let window) = state else { return }
        let phase: ScenePhase = !window.occlusionState.contains(.visible) || window.isMiniaturized
            ? .background
            : (window.isKeyWindow || window.attachedSheet?.isKeyWindow == true ? .active : .inactive)
        guard visibility.phase != phase else { return }
        visibility.phase = phase
        Log.ui.info("MacConversationWindow.phase \(phase)")
        if phase == .background { leave() }
    }

    func windowWillClose(_ notification: Notification) {
        guard case .open(let window) = state else { return }
        state = .closed
        visibility.phase = .background
        client.conversations.setTranscriptVisible(false)
        window.contentView = nil
        NSApplication.shared.setActivationPolicy(.accessory)
        Log.ui.info("MacConversationWindow.close")
        leave()
    }
}

private struct MacClientRoot: View {
    let client: OxClient
    let access: ConnectionAccess
    let visibility: MacWindowVisibility

    @AppStorage(Theme.Appearance.storageKey) private var appearance = Theme.Appearance.system
    @State private var appState = AppStateStore.shared
    @State private var skillImports = SkillImportCoordinator()
    @State private var conversationImports = ConversationImportCoordinator()
    @State private var presentations = AppPresentationCoordinator.shared

    var body: some View {
        content
            .appPresentations(presentations)
            .onChange(of: appearance, initial: true) { _, value in value.apply() }
            .environment(client.services)
            .environment(access)
            .environment(\.webPageOverlay) { AnyView(BrowserDownloadsBar(page: $0)) }
            .environment(\.horizontalSizeClass, .regular)
            .environment(\.scenePhase, visibility.phase)
    }

    @ViewBuilder
    private var content: some View {
        if appState.value.onboarded {
            RootView(client: client, skillImports: skillImports, conversationImports: conversationImports)
        } else {
            OnboardingView(prepareStorage: { try await client.prepareStorage() }) {
                do {
                    try appState.update {
                        $0.onboarded = true
                        $0.whatsNewSeenVersion = WhatsNew.appVersion
                    }
                } catch {
                    Log.app.error("Onboarding.save failed", error: error)
                }
            }
        }
    }
}

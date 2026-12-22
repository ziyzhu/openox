import AppKit
import Darwin
import UserNotifications

@main
struct MacMain {
    @MainActor
    static func main() {
        let application = NSApplication.shared
        let delegate = MacApplication()
        application.delegate = delegate
        application.setActivationPolicy(.accessory)
        withExtendedLifetime(delegate) {
            application.run()
        }
    }
}

@MainActor
final class MacApplication: NSObject, NSApplicationDelegate {
    private enum Termination {
        case idle
        case confirming
        case confirmed
        case stopping
    }

    private let notifications = NotificationResponder()
    private var runtime: MacProfileRuntime?
    private var transport: ProfileServer?
    private var menu: MacMenu?
    private var conversations: MacConversationWindow?
    private var startup: Task<Void, Never>?
    private var termination = Termination.idle
    private var receivedSignal = false
    private var signals: [DispatchSourceSignal] = []

    func applicationDidFinishLaunching(_ notification: Notification) {
        UNUserNotificationCenter.current().delegate = notifications
        let runtime = MacProfileRuntime.shared
        let access = ConnectionAccess()
        let transport = ProfileServer(runtime: runtime, access: access)
        self.runtime = runtime
        self.transport = transport
        let conversations = MacConversationWindow(client: OxClient(runtime: runtime), access: access, visibility: runtime.visibility)
        self.conversations = conversations
        observeNotificationRoute()
        menu = MacMenu(runtime: runtime, access: access, conversations: conversations)
        PerfMonitor.shared.start(host: Device.hostKind, mode: Device.hostMode)
        #if DEBUG
        MacWindowSnapshot.install()
        #endif
        for number in [SIGINT, SIGTERM] {
            signal(number, SIG_IGN)
            let source = DispatchSource.makeSignalSource(signal: number, queue: .main)
            source.setEventHandler { [weak self] in
                RunLoop.main.perform(inModes: [.common]) {
                    MainActor.assumeIsolated {
                        self?.receivedSignal = true
                        NSApplication.shared.terminate(nil)
                    }
                }
            }
            source.resume()
            signals.append(source)
        }
        startup = Task {
            do {
                try await runtime.prepare()
                try Task.checkCancellation()
                if ProcessInfo.processInfo.arguments.contains("--allow-connections") { access.allowsConnections = true }
                if ProcessInfo.processInfo.arguments.contains("--disable-connections") { access.allowsConnections = false }
                transport.reconcile()
                Log.app.info("MacApp prepared connectionsEnabled=\(access.allowsConnections)")
                if ProcessInfo.processInfo.arguments.contains("--window") { conversations.show() }
            } catch {
                Log.app.error("MacApp preparation failed", error: error)
            }
        }
    }

    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows: Bool) -> Bool {
        conversations?.show()
        return false
    }

    private func observeNotificationRoute() {
        let pending = withObservationTracking {
            NotificationRoute.shared.pending
        } onChange: { [weak self] in
            Task { @MainActor [weak self] in self?.observeNotificationRoute() }
        }
        if pending != nil { conversations?.show() }
    }

    func applicationDidResignActive(_ notification: Notification) {
        conversations?.applicationResigned()
    }

    func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
        let requiresImmediateExit = receivedSignal || isSystemQuit
        Log.app.info("MacApp termination requested state=\(termination) immediate=\(requiresImmediateExit)")
        switch termination {
        case .stopping:
            return .terminateLater
        case .confirming where !requiresImmediateExit:
            sender.activate()
            return .terminateCancel
        case .confirming:
            sender.abortModal()
            return stop(sender)
        case .idle where !requiresImmediateExit && runtime?.conversations.hasRunningLocalConversation == true:
            termination = .confirming
            RunLoop.main.perform(inModes: [.common]) { [weak self] in
                MainActor.assumeIsolated { self?.resolveQuit(sender) }
            }
            return .terminateCancel
        case .idle, .confirmed:
            return stop(sender)
        }
    }

    private func resolveQuit(_ sender: NSApplication) {
        guard case .confirming = termination else { return }
        let choice = confirmQuit()
        guard case .confirming = termination else { return }
        Log.app.info("MacApp termination choice=\(choice)")
        switch choice {
        case .keepRunning:
            termination = .idle
            conversations?.close()
        case .cancel:
            termination = .idle
        case .quit:
            termination = .confirmed
            sender.terminate(nil)
        }
    }

    private enum QuitChoice {
        case keepRunning
        case quit
        case cancel
    }

    private var isSystemQuit: Bool {
        guard let event = NSAppleEventManager.shared().currentAppleEvent,
              event.eventClass == kCoreEventClass, event.eventID == kAEQuitApplication,
              let reason = event.attributeDescriptor(forKeyword: kAEQuitReason) else { return false }
        let reasons = [kAEQuitAll, kAEShutDown, kAERestart, kAEReallyLogOut]
        return reasons.contains(reason.enumCodeValue) || reasons.contains(reason.typeCodeValue)
    }

    private func confirmQuit() -> QuitChoice {
        NSApplication.shared.activate()
        let alert = NSAlert()
        alert.messageText = L10n.string("Ox is still working")
        alert.informativeText = L10n.string("Quitting stops conversations that are still running. Keep Ox in the menu bar to let them finish.")
        alert.addButton(withTitle: L10n.string("Keep Running in Menu Bar")).setAccessibilityIdentifier("mac-quit-keep-running")
        let quit = alert.addButton(withTitle: L10n.string("Quit Anyway"))
        quit.hasDestructiveAction = true
        quit.setAccessibilityIdentifier("mac-quit-anyway")
        let cancel = alert.addButton(withTitle: L10n.string("Cancel"))
        cancel.keyEquivalent = "\u{1b}"
        cancel.setAccessibilityIdentifier("mac-quit-cancel")
        alert.window.preventsApplicationTerminationWhenModal = false
        return switch alert.runModal() {
        case .alertFirstButtonReturn: .keepRunning
        case .alertSecondButtonReturn: .quit
        default: .cancel
        }
    }

    private func stop(_ sender: NSApplication) -> NSApplication.TerminateReply {
        termination = .stopping
        startup?.cancel()
        transport?.stop()
        conversations?.dismissSheets()
        Task {
            let flushed = await runtime?.conversations.stopAllAndFlush() ?? true
            Log.app.info("MacApp terminating flushed=\(flushed)")
            LogFile.shared.synchronize()
            if !flushed {
                termination = .idle
                receivedSignal = false
                transport?.reconcile()
            }
            sender.reply(toApplicationShouldTerminate: flushed)
        }
        return .terminateLater
    }
}

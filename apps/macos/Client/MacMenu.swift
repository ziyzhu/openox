import AppKit

@MainActor
final class MacMenu: NSObject, NSMenuDelegate {
    private let runtime: MacProfileRuntime
    private let access: ConnectionAccess
    private let item = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
    private let windows = MacServiceWindows()
    private let conversations: MacConversationWindow

    init(runtime: MacProfileRuntime, access: ConnectionAccess, conversations: MacConversationWindow) {
        self.runtime = runtime
        self.access = access
        self.conversations = conversations
        super.init()
        let icon = NSImage(named: "OxMenuIcon")
        icon?.size = NSSize(width: 18, height: 18)
        icon?.isTemplate = true
        item.button?.image = icon
        item.button?.toolTip = "Ox"
        item.button?.setAccessibilityLabel("Ox")
        let menu = NSMenu()
        menu.delegate = self
        item.menu = menu
        installApplicationMenu()
    }

    func menuWillOpen(_ menu: NSMenu) {
        menu.removeAllItems()
        let status = switch runtime.state {
        case .stopped: "Ox stopped"
        case .preparing: "Ox preparing…"
        case .running: "Ox running"
        case .failed(let message): "Ox failed: \(message)"
        }
        let heading = NSMenuItem(title: status, action: nil, keyEquivalent: "")
        heading.isEnabled = false
        menu.addItem(heading)
        let open = NSMenuItem(title: "Open Ox", action: #selector(showConversations), keyEquivalent: "o")
        open.target = self
        open.setAccessibilityIdentifier("mac-menu-open")
        menu.addItem(open)
        menu.addItem(.separator())
        menu.addItem(profilesItem())
        let connections = NSMenuItem(title: "Allow connections", action: #selector(toggleConnections), keyEquivalent: "")
        connections.target = self
        connections.state = access.allowsConnections ? .on : .off
        menu.addItem(connections)
        let pages = NSMenu()
        for service in runtime.services.services.sorted(by: { $0.title < $1.title }) {
            let sessions = service.servicePages
            for page in sessions {
                let title = sessions.count == 1 ? service.title : "\(service.title) — \(page.logLabel)"
                let entry = NSMenuItem(title: title, action: #selector(openPage(_:)), keyEquivalent: "")
                entry.target = self
                entry.representedObject = MacServiceWindows.Selection(service: service, session: page)
                pages.addItem(entry)
            }
        }
        if pages.items.isEmpty {
            let empty = NSMenuItem(title: "No active service pages", action: nil, keyEquivalent: "")
            empty.isEnabled = false
            pages.addItem(empty)
        }
        let inspect = NSMenuItem(title: "Open service page", action: nil, keyEquivalent: "")
        inspect.submenu = pages
        menu.addItem(inspect)
        menu.addItem(.separator())
        menu.addItem(NSMenuItem(title: "Quit Ox", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q"))
    }

    private func profilesItem() -> NSMenuItem {
        let storage = StorageRoot.shared
        let profiles = NSMenu()
        for profile in storage.profiles {
            let entry = NSMenuItem(title: profile.name, action: #selector(selectProfile(_:)), keyEquivalent: "")
            entry.target = self
            entry.representedObject = profile.id
            entry.state = profile.id == storage.activeId ? .on : .off
            entry.isEnabled = !storage.isBusy
            profiles.addItem(entry)
        }
        for missing in storage.unavailableProfiles {
            let entry = NSMenuItem(title: "\(missing.name ?? "Profile") (unavailable)", action: nil, keyEquivalent: "")
            entry.isEnabled = false
            profiles.addItem(entry)
        }
        profiles.addItem(.separator())
        for (title, action) in [("New Profile…", #selector(createProfile)), ("Open Existing…", #selector(openProfile))] {
            let entry = NSMenuItem(title: title, action: action, keyEquivalent: "")
            entry.target = self
            entry.isEnabled = !storage.isBusy
            profiles.addItem(entry)
        }
        let item = NSMenuItem(title: storage.active.map { "Profile: \($0.name)" } ?? "Profile", action: nil, keyEquivalent: "")
        item.submenu = profiles
        return item
    }

    @objc private func selectProfile(_ sender: NSMenuItem) {
        guard let id = sender.representedObject as? UUID,
              let profile = StorageRoot.shared.profiles.first(where: { $0.id == id }) else { return }
        Log.ui.info("MacMenu.selectProfile id=\(id)")
        runProfileOperation("Couldn't Switch Profile") { try await StorageRoot.shared.switchTo(profile) }
    }

    @objc private func createProfile() {
        NSApplication.shared.activate()
        let alert = NSAlert()
        alert.messageText = "New Profile"
        alert.informativeText = "Profiles hold conversations, files, and memory. The new Profile opens right away."
        let field = NSTextField(frame: NSRect(x: 0, y: 0, width: 260, height: 24))
        field.placeholderString = "Name"
        alert.accessoryView = field
        alert.addButton(withTitle: "Create")
        alert.addButton(withTitle: "Cancel")
        alert.window.initialFirstResponder = field
        guard alert.runModal() == .alertFirstButtonReturn else { return }
        let name = field.stringValue.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !name.isEmpty else { return }
        Log.ui.info("MacMenu.createProfile")
        runProfileOperation("Couldn't Create Profile") { try await StorageRoot.shared.createProfile(name: name) }
    }

    @objc private func openProfile() {
        NSApplication.shared.activate()
        let panel = NSOpenPanel()
        panel.title = "Open Profile — Ox"
        panel.message = "Choose a Profile folder, such as one in iCloud Drive or exported from another device."
        panel.prompt = "Open Profile"
        panel.canChooseDirectories = true
        panel.canChooseFiles = false
        panel.allowsMultipleSelection = false
        guard panel.runModal() == .OK, let url = panel.url else { return }
        Log.ui.info("MacMenu.openProfile name=\(url.lastPathComponent)")
        runProfileOperation("Couldn't Open Profile") { _ = try await StorageRoot.shared.openProfile(at: url) }
    }

    private func runProfileOperation(_ title: String, _ operation: @escaping @MainActor () async throws -> Void) {
        Task {
            do { try await operation() } catch {
                Log.ui.error("MacMenu.profile failed title=\(title)", error: error)
                NSApplication.shared.activate()
                let alert = NSAlert()
                alert.messageText = title
                alert.informativeText = error.localizedDescription
                alert.runModal()
            }
        }
    }

    @objc private func toggleConnections() {
        access.allowsConnections.toggle()
    }

    @objc private func showConversations() {
        Log.ui.info("MacMenu.openConversations")
        conversations.show()
    }

    @objc private func openPage(_ sender: NSMenuItem) {
        guard let selection = sender.representedObject as? MacServiceWindows.Selection else { return }
        windows.open(selection)
    }

    @objc private func newConversation() { conversations.perform(.newConversation) }
    @objc private func openSettings() { conversations.perform(.openSettings) }
    @objc private func toggleSidebar() { conversations.perform(.toggleSidebar) }
    @objc private func searchConversations() { conversations.perform(.searchConversations) }

    private func item(_ title: String, _ action: Selector?, _ key: String = "", _ modifiers: NSEvent.ModifierFlags = .command, own: Bool = false, symbol: String? = nil) -> NSMenuItem {
        let item = NSMenuItem(title: title, action: action, keyEquivalent: key)
        item.keyEquivalentModifierMask = modifiers
        if own { item.target = self }
        if let symbol { item.image = NSImage(systemSymbolName: symbol, accessibilityDescription: nil) }
        return item
    }

    private func alternate(_ item: NSMenuItem) -> NSMenuItem {
        item.isHidden = true
        item.allowsKeyEquivalentWhenHidden = true
        return item
    }

    private func submenu(_ title: String, _ items: [NSMenuItem]) -> NSMenuItem {
        let menu = NSMenu(title: title)
        items.forEach(menu.addItem)
        let holder = NSMenuItem(title: title, action: nil, keyEquivalent: "")
        holder.submenu = menu
        return holder
    }

    private func installApplicationMenu() {
        let application = NSApplication.shared
        let services = NSMenu(title: "Services")
        let servicesItem = NSMenuItem(title: "Services", action: nil, keyEquivalent: "")
        servicesItem.submenu = services
        let window = submenu("Window", [
            item("Minimize", #selector(NSWindow.performMiniaturize(_:)), "m"),
            item("Zoom", #selector(NSWindow.performZoom(_:))),
            .separator(),
            item("Bring All to Front", #selector(NSApplication.arrangeInFront(_:))),
        ])
        let help = submenu("Help", [])
        let main = NSMenu()
        [
            submenu("Ox", [
                item("About Ox", #selector(NSApplication.orderFrontStandardAboutPanel(_:))),
                .separator(),
                item("Settings…", #selector(openSettings), ",", own: true, symbol: "gearshape"),
                .separator(),
                servicesItem,
                .separator(),
                item("Hide Ox", #selector(NSApplication.hide(_:)), "h"),
                item("Hide Others", #selector(NSApplication.hideOtherApplications(_:)), "h", [.command, .option]),
                item("Show All", #selector(NSApplication.unhideAllApplications(_:))),
                .separator(),
                item("Quit Ox", #selector(NSApplication.terminate(_:)), "q"),
            ]),
            submenu("File", [
                item("New Conversation", #selector(newConversation), "n", own: true, symbol: "square.and.pencil"),
                .separator(),
                item("Close Window", #selector(NSWindow.performClose(_:)), "w"),
            ]),
            submenu("Edit", [
                item("Undo", Selector(("undo:")), "z"),
                item("Redo", Selector(("redo:")), "z", [.command, .shift]),
                .separator(),
                item("Cut", #selector(NSText.cut(_:)), "x"),
                item("Copy", #selector(NSText.copy(_:)), "c"),
                item("Paste", #selector(NSText.paste(_:)), "v"),
                item("Delete", #selector(NSText.delete(_:))),
                item("Select All", #selector(NSText.selectAll(_:)), "a"),
                .separator(),
                item("Find Conversations…", #selector(searchConversations), "f", own: true, symbol: "magnifyingglass"),
            ]),
            submenu("View", [
                item("Show Conversations", #selector(showConversations), "0", own: true),
                item("Toggle Sidebar", #selector(toggleSidebar), "b", own: true, symbol: "sidebar.left"),
                alternate(item("Toggle Sidebar", #selector(toggleSidebar), "s", [.command, .control], own: true)),
                .separator(),
                item("Enter Full Screen", #selector(NSWindow.toggleFullScreen(_:)), "f", [.command, .control]),
            ]),
            window,
            help,
        ].forEach(main.addItem)
        application.servicesMenu = services
        application.windowsMenu = window.submenu
        application.helpMenu = help.submenu
        application.mainMenu = main
    }
}

import AppKit
import SwiftUI

@MainActor
final class MacInteractionWindow: NSObject, NSWindowDelegate {
    let window: NSWindow
    private var onClose: (() -> Void)?

    init<V: View>(title: String, size: NSSize = NSSize(width: 1000, height: 700), view: V, onClose: @escaping () -> Void) {
        let available = NSScreen.main?.visibleFrame.size ?? NSSize(width: 1064, height: 796)
        window = NSWindow(
            contentRect: NSRect(x: 0, y: 0, width: min(size.width, available.width - 64), height: min(size.height, available.height - 96)),
            styleMask: [.titled, .closable, .resizable], backing: .buffered, defer: false
        )
        self.onClose = onClose
        super.init()
        window.title = title
        window.isReleasedWhenClosed = false
        window.delegate = self
        window.contentView = NSHostingView(rootView: view)
        window.center()
        window.makeKeyAndOrderFront(nil)
        NSApplication.shared.activate()
    }

    func dismiss() {
        onClose = nil
        window.close()
        window.contentView = nil
    }

    func windowWillClose(_ notification: Notification) {
        let close = onClose
        onClose = nil
        close?()
    }
}

@MainActor
enum MacCredentialPrompt {
    static func choose(title: String, message: String, buttons: [String]) async throws -> Int {
        let alert = NSAlert()
        alert.messageText = title
        alert.informativeText = message
        for (index, title) in buttons.enumerated() {
            alert.addButton(withTitle: title).setAccessibilityIdentifier("mac-auth-choice-\(index)")
        }
        let owner = MacInteractionWindow(title: title, size: NSSize(width: 440, height: 180), view: Text(message).padding(24)) { alert.window.sheetParent?.endSheet(alert.window, returnCode: .abort) }
        defer { owner.dismiss() }
        let response = await withTaskCancellationHandler {
            await withOnceContinuation { resume in
                if Task.isCancelled { resume(NSApplication.ModalResponse.abort) }
                else { alert.beginSheetModal(for: owner.window) { resume($0) } }
            }
        } onCancel: {
            Task { @MainActor in alert.window.sheetParent?.endSheet(alert.window, returnCode: .abort) }
        }
        try Task.checkCancellation()
        let index = response.rawValue - NSApplication.ModalResponse.alertFirstButtonReturn.rawValue
        guard buttons.indices.contains(index) else { throw CancellationError() }
        return index
    }

    static func form(_ request: UserInputRequest, message: String) async throws -> [String: String] {
        let fields = request.fields
        let alert = NSAlert()
        alert.messageText = request.body
        alert.informativeText = message
        alert.addButton(withTitle: request.savesSecrets ? "Save" : "Submit").setAccessibilityIdentifier("mac-user-input-submit")
        alert.addButton(withTitle: request.refusal == nil ? "Cancel" : "Not Now").setAccessibilityIdentifier("mac-user-input-cancel")
        if let refusal = request.refusal { alert.addButton(withTitle: refusal).setAccessibilityIdentifier("mac-user-input-refuse") }
        if let link = request.link { alert.addButton(withTitle: link.label).setAccessibilityIdentifier("mac-user-input-link") }
        let refuseResponse: NSApplication.ModalResponse? = request.refusal == nil ? nil : .alertThirdButtonReturn
        let linkResponse = NSApplication.ModalResponse(rawValue: NSApplication.ModalResponse.alertThirdButtonReturn.rawValue + (request.refusal == nil ? 0 : 1))
        let rowHeight: CGFloat = 36
        let inputs: [NSTextField] = fields.enumerated().map { index, field in
            let frame = NSRect(x: 0, y: CGFloat(fields.count - 1 - index) * rowHeight, width: 320, height: 24)
            let input = field.kind == .secure ? NSSecureTextField(frame: frame) : NSTextField(frame: frame)
            input.placeholderString = field.label
            input.stringValue = field.prefill ?? ""
            input.setAccessibilityIdentifier("mac-user-input-field-\(field.name)")
            return input
        }
        let container = NSView(frame: NSRect(x: 0, y: 0, width: 320, height: CGFloat(fields.count) * rowHeight - 12))
        inputs.forEach(container.addSubview)
        alert.accessoryView = container
        let owner = MacInteractionWindow(title: request.body, size: NSSize(width: 440, height: 180), view: Text(request.body).padding(24)) { alert.window.sheetParent?.endSheet(alert.window, returnCode: .abort) }
        defer {
            inputs.forEach { $0.stringValue = "" }
            owner.dismiss()
        }
        while true {
            let response = await withTaskCancellationHandler {
                await withOnceContinuation { resume in
                    if Task.isCancelled { resume(NSApplication.ModalResponse.abort) }
                    else { alert.beginSheetModal(for: owner.window) { resume($0) } }
                }
            } onCancel: {
                Task { @MainActor in alert.window.sheetParent?.endSheet(alert.window, returnCode: .abort) }
            }
            try Task.checkCancellation()
            if response == refuseResponse {
                request.refuse()
                throw CancellationError()
            }
            if response == linkResponse, let url = request.link?.url {
                NSWorkspace.shared.open(url)
                continue
            }
            guard response == .alertFirstButtonReturn else { throw CancellationError() }
            let values = Dictionary(uniqueKeysWithValues: zip(fields.map(\.name), inputs.map(\.stringValue)))
            guard request.isComplete(values) else { continue }
            return values
        }
    }
}

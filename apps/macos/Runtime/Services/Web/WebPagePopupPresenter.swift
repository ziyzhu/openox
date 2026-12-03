import AppKit
import WebKit

@MainActor
enum WebPagePopupPresenter {
    private final class WindowDelegate: NSObject, NSWindowDelegate {
        let onUserDismiss: () -> Void
        var closingFromScript = false

        init(onUserDismiss: @escaping () -> Void) {
            self.onUserDismiss = onUserDismiss
        }

        func windowWillClose(_ notification: Notification) {
            if !closingFromScript { onUserDismiss() }
        }
    }

    private static var delegates: [ObjectIdentifier: WindowDelegate] = [:]

    static func present(_ webView: WKWebView, onUserDismiss: @escaping () -> Void) -> (() -> Void)? {
        let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 520, height: 720),
                              styleMask: [.titled, .closable, .resizable], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.contentView = webView
        webView.setAccessibilityIdentifier("webPagePopup.page")
        window.center()
        let delegate = WindowDelegate(onUserDismiss: onUserDismiss)
        let key = ObjectIdentifier(window)
        delegates[key] = delegate
        window.delegate = delegate
        window.makeKeyAndOrderFront(nil)
        NSApp.activate()
        return { [weak window, weak delegate] in
            delegate?.closingFromScript = true
            window?.close()
            delegates[key] = nil
        }
    }
}

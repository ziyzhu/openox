import Foundation
import ObjectiveC
import WebKit

@MainActor
final class WebPagePopups: NSObject, WKUIDelegate {
    enum Installation: String {
        case installed
        case pending
        case unsupported
    }

    static let shared = WebPagePopups()

    private struct Popup {
        let webView: WKWebView
        let dismiss: () -> Void
    }

    private static let createSelector = NSSelectorFromString("webView:createWebViewWithConfiguration:forNavigationAction:windowFeatures:")
    private var popups: [ObjectIdentifier: Popup] = [:]
    private var extendedClasses: Set<ObjectIdentifier> = []

    @discardableResult
    func install(on page: WebPage) -> Installation {
        guard let webView = Self.backingWebView(page) else { return .pending }
        guard let delegate = webView.uiDelegate, let delegateClass = object_getClass(delegate) else {
            Log.webView.error("WebPagePopups.install status=unsupported reason=no-ui-delegate")
            return .unsupported
        }
        let key = ObjectIdentifier(delegateClass)
        if !extendedClasses.contains(key) {
            if class_respondsToSelector(delegateClass, Self.createSelector) {
                Log.webView.error("WebPagePopups.install status=unsupported reason=existing-handler class=\(NSStringFromClass(delegateClass))")
                return .unsupported
            }
            let handler: @convention(block) (AnyObject, WKWebView, WKWebViewConfiguration, WKNavigationAction, WKWindowFeatures) -> WKWebView? = { _, opener, configuration, action, _ in
                MainActor.assumeIsolated { WebPagePopups.shared.open(from: opener, configuration: configuration, action: action) }
            }
            guard class_addMethod(delegateClass, Self.createSelector, imp_implementationWithBlock(handler), "@@:@@@@") else {
                Log.webView.error("WebPagePopups.install status=unsupported reason=add-method-failed")
                return .unsupported
            }
            extendedClasses.insert(key)
            Log.webView.info("WebPagePopups.install extended class=\(NSStringFromClass(delegateClass))")
        }
        webView.uiDelegate = delegate
        webView.configuration.preferences.javaScriptCanOpenWindowsAutomatically = true
        return .installed
    }

    func webViewDidClose(_ webView: WKWebView) {
        Log.webView.info("WebPagePopups.close reason=script host=\(webView.url?.host?.lowercased() ?? "?")")
        close(webView)
    }

    private func open(from opener: WKWebView, configuration: WKWebViewConfiguration, action: WKNavigationAction) -> WKWebView? {
        guard let url = action.request.url, BrowserNavigation.allowsServiceNavigation(url) else {
            Log.webView.warning("WebPagePopups.open status=rejected scheme=\(action.request.url?.scheme ?? "none")")
            return nil
        }
        configuration.userContentController = WKUserContentController()
        let popup = WKWebView(frame: opener.bounds, configuration: configuration)
        popup.uiDelegate = self
        popup.customUserAgent = opener.customUserAgent
        #if DEBUG
        popup.isInspectable = true
        #endif
        guard let dismiss = WebPagePopupPresenter.present(popup, onUserDismiss: { [weak self, weak popup] in
            guard let popup else { return }
            Log.webView.info("WebPagePopups.close reason=user")
            self?.closeFromUser(popup)
        }) else {
            Log.webView.error("WebPagePopups.open status=unpresentable host=\(url.host?.lowercased() ?? "?")")
            return nil
        }
        popups[ObjectIdentifier(popup)] = Popup(webView: popup, dismiss: dismiss)
        Log.webView.info("WebPagePopups.open status=presented host=\(url.host?.lowercased() ?? "?") open=\(popups.count)")
        return popup
    }

    private func closeFromUser(_ webView: WKWebView) {
        guard let popup = popups.removeValue(forKey: ObjectIdentifier(webView)) else { return }
        popup.webView.stopLoading()
        popup.webView.evaluateJavaScript("window.close()")
    }

    private func close(_ webView: WKWebView) {
        guard let popup = popups.removeValue(forKey: ObjectIdentifier(webView)) else { return }
        popup.webView.stopLoading()
        popup.dismiss()
    }

    private static func backingWebView(_ page: WebPage) -> WKWebView? {
        for child in Mirror(reflecting: page).children where child.label?.contains("backingWebView") == true {
            if let webView = child.value as? WKWebView { return webView }
            if let webView = Mirror(reflecting: child.value).children.first?.value as? WKWebView { return webView }
        }
        return nil
    }
}

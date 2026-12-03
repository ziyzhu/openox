import UIKit
import WebKit

@MainActor
enum WebPagePopupPresenter {
    private final class Controller: UIViewController, UIAdaptivePresentationControllerDelegate {
        let webView: WKWebView
        let onUserDismiss: () -> Void

        init(webView: WKWebView, onUserDismiss: @escaping () -> Void) {
            self.webView = webView
            self.onUserDismiss = onUserDismiss
            super.init(nibName: nil, bundle: nil)
        }

        required init?(coder: NSCoder) { nil }

        override func viewDidLoad() {
            super.viewDidLoad()
            view.backgroundColor = .systemBackground
            webView.translatesAutoresizingMaskIntoConstraints = false
            webView.accessibilityIdentifier = "webPagePopup.page"
            view.addSubview(webView)
            NSLayoutConstraint.activate([
                webView.topAnchor.constraint(equalTo: view.safeAreaLayoutGuide.topAnchor),
                webView.bottomAnchor.constraint(equalTo: view.bottomAnchor),
                webView.leadingAnchor.constraint(equalTo: view.leadingAnchor),
                webView.trailingAnchor.constraint(equalTo: view.trailingAnchor),
            ])
            let close = UIBarButtonItem(systemItem: .close, primaryAction: UIAction { [weak self] _ in
                self?.dismiss(animated: true) { self?.onUserDismiss() }
            })
            close.accessibilityIdentifier = "webPagePopup.close"
            navigationItem.leftBarButtonItem = close
        }

        func presentationControllerDidDismiss(_ presentationController: UIPresentationController) {
            onUserDismiss()
        }
    }

    static func present(_ webView: WKWebView, onUserDismiss: @escaping () -> Void) -> (() -> Void)? {
        guard let presenter = topController() else { return nil }
        let controller = Controller(webView: webView, onUserDismiss: onUserDismiss)
        let navigation = UINavigationController(rootViewController: controller)
        navigation.presentationController?.delegate = controller
        presenter.present(navigation, animated: true)
        return { [weak navigation] in navigation?.dismiss(animated: true) }
    }

    private static func topController() -> UIViewController? {
        let window = UIApplication.shared.connectedScenes
            .compactMap { $0 as? UIWindowScene }
            .filter { $0.activationState == .foregroundActive }
            .flatMap(\.windows)
            .first(where: \.isKeyWindow)
        var controller = window?.rootViewController
        while let presented = controller?.presentedViewController, !presented.isBeingDismissed { controller = presented }
        return controller
    }
}

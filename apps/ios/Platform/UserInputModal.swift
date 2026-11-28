import SwiftUI
import UIKit

@MainActor
final class UserInputModal: NSObject, UIAdaptivePresentationControllerDelegate {
    private var continuation: CheckedContinuation<[String: String], Error>?
    private var controller: UIViewController?
    private let identifier: String

    private init(identifier: String) {
        self.identifier = identifier
    }

    static func present(_ request: UserInputRequest, accessibilityIdentifier: String) async throws -> [String: String] {
        guard let scene = UIApplication.shared.connectedScenes.compactMap({ $0 as? UIWindowScene })
            .first(where: { $0.activationState == .foregroundActive }),
              var presenter = scene.keyWindow?.rootViewController else { throw CancellationError() }
        while let presented = presenter.presentedViewController { presenter = presented }
        let modal = UserInputModal(identifier: accessibilityIdentifier)
        return try await modal.present(request, from: presenter)
    }

    private func present(_ request: UserInputRequest, from presenter: UIViewController) async throws -> [String: String] {
        try await withTaskCancellationHandler {
            try Task.checkCancellation()
            return try await withCheckedThrowingContinuation { continuation in
                self.continuation = continuation
                let form = UserInputForm(request: request, onSubmit: { [weak self] values in
                    self?.finish(.success(values))
                }, onCancel: { [weak self] in
                    self?.finish(.failure(CancellationError()))
                })
                .padding(Theme.Spacing.lg)
                .accessibilityElement(children: .contain)
                .accessibilityIdentifier(identifier)
                let controller = UIHostingController(rootView: form)
                let width = presenter.view.bounds.width
                controller.sheetPresentationController?.detents = [.custom { context in
                    min(controller.sizeThatFits(in: CGSize(width: width, height: .greatestFiniteMagnitude)).height, context.maximumDetentValue)
                }]
                controller.sheetPresentationController?.prefersGrabberVisible = true
                controller.presentationController?.delegate = self
                self.controller = controller
                Log.ui.info("UserInputModal.present id=\(identifier) fields=\(request.fields.count) link=\(request.link != nil)")
                presenter.present(controller, animated: true)
            }
        } onCancel: {
            Task { @MainActor in self.finish(.failure(CancellationError())) }
        }
    }

    func presentationControllerDidDismiss(_ presentationController: UIPresentationController) {
        finish(.failure(CancellationError()))
    }

    private func finish(_ result: Result<[String: String], Error>) {
        guard let continuation else { return }
        self.continuation = nil
        let outcome = if case .success = result { "submitted" } else { "cancelled" }
        Log.ui.info("UserInputModal.complete id=\(identifier) outcome=\(outcome)")
        let controller = self.controller
        self.controller = nil
        if controller?.presentingViewController != nil {
            controller?.dismiss(animated: true) { continuation.resume(with: result) }
        } else {
            continuation.resume(with: result)
        }
    }
}

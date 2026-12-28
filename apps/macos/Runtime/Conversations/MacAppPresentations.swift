import Foundation
import SwiftUI
import WebKit

@MainActor
final class MacAppPresentations: ServiceHandoffPresenting, ProviderAuthenticating {
    static let shared = MacAppPresentations()

    private let windows = MacServiceWindows()

    var presentations: AppPresentations {
        AppPresentations(
            serviceHandoff: self,
            messages: AppPresentations.unavailable.messages,
            providerAuthentication: self,
            browser: { [windows] service, page in windows.open(.init(service: service, session: page)) },
            userInput: { request in
                do {
                    let message = request.isSensitive
                        ? "Protected fields are sent only to \(request.serviceDomain ?? "the service") and never enter the conversation."
                        : ""
                    return try await MacCredentialPrompt.form(request, message: message)
                } catch is CancellationError { return nil }
            },
            serviceControl: { conversation, control in
                Log.service.info("MacPresentation.control conversation=\(conversation.id) domain=\(control.domain)")
                switch control {
                case .login(let domain, _):
                    return await conversation.loginService(domain: domain, resumeAgent: false)
                case .botControl, .payment:
                    return nil
                }
            }
        )
    }

    func present(session: ServiceHandoffSession) async -> ServiceHandoffSession.Outcome {
        let owner = MacInteractionWindow(
            title: "\(session.navigationTitle) — Ox",
            view: MacServiceHandoffView(session: session)
        ) { session.cancel() }
        defer { owner.dismiss() }
        Log.service.info("MacPresentation.handoff domain=\(session.serviceDomain)")
        return await session.run()
    }

    func present(session: ProviderAuthenticationSession) async -> ProviderAuthenticationSession.Outcome {
        do {
            let client = session.client
            var useAccount = client.subscriptionAccount != nil
            if useAccount && client.acceptsAPIKey {
                let choice = try await MacCredentialPrompt.choose(
                    title: client.displayName, message: "Choose how to authenticate on this Mac.",
                    buttons: ["Log in", "Enter credential", "Cancel"]
                )
                guard choice != 2 else { throw CancellationError() }
                useAccount = choice == 0
            }
            if useAccount, let account = client.subscriptionAccount {
                let authorized = try await account.login(using: SubscriptionAuthorizationPresenter(
                    oauth: { await OAuthWebLogin.present(authorizeURL: $0, redirectPrefix: $1) },
                    device: { await OAuthWebLogin.presentDevice(authorizeURL: $0, userCode: $1, poll: $2) }
                ))
                try Task.checkCancellation()
                session.complete(authorized ? .authenticated : .cancelled)
            } else if client.acceptsAPIKey {
                let request = UserInputRequest(body: client.displayName, fields: [
                    UserInputField(name: "key", label: "API key", kind: .secure, prefill: nil, contentType: nil, storage: .plain),
                ], link: client.website.map { UserInputLink(url: $0, label: "Get API Key") })
                let values = try await MacCredentialPrompt.form(request, message: "Enter credentials on this Mac. They are stored securely and are not sent to the conversation.")
                try Task.checkCancellation()
                try Secret.saveProviderKey((values["key"] ?? "").trimmingCharacters(in: .whitespacesAndNewlines), definition: session.definition)
                session.complete(.credentialStored)
            } else {
                session.complete(.failed)
            }
        } catch is CancellationError {
            session.complete(.cancelled)
        } catch {
            Log.service.error("MacPresentation.provider failed provider=\(session.definition.id)", error: error)
            session.complete(.failed)
        }
        return await session.run()
    }
}

private struct MacServiceHandoffView: View {
    let session: ServiceHandoffSession

    var body: some View {
        VStack(spacing: 0) {
            WebBrowserView(
                page: session.page,
                mode: .handoff,
                fallbackHost: session.serviceDomain,
                navigate: { session.navigate(to: $0) },
                goBack: { session.goBack() },
                goForward: { session.goForward() },
                reloadOrStop: {
                    if session.page.isLoading {
                        session.page.stopLoading()
                    } else {
                        session.reload()
                    }
                }
            )
            ServiceHandoffActions(
                cancelAccessibilityIdentifier: "serviceHandoff.cancel",
                doneAccessibilityIdentifier: A11yID.ServiceHandoff.done,
                cancel: { session.cancel() },
                done: { session.dismissPresentation() }
            )
            .padding([.horizontal, .bottom], 20)
        }
    }
}

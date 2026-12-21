import Foundation

@MainActor
struct FreeModelStart {
    let providerID: String
    let providerName: String
    let modelID: String
    let account: any SubscriptionAccount

    static var offered: FreeModelStart? {
        ProviderRegistry.shared.clients(in: AppRegion.shared.region)
            .compactMap { client -> (start: FreeModelStart, priority: Int)? in
                guard let offer = client.gettingStartedOffer, let model = offer.model, let account = client.subscriptionAccount else { return nil }
                let name = client.displayName.hasSuffix(" API") ? String(client.displayName.dropLast(4)) : client.displayName
                return (FreeModelStart(providerID: client.id, providerName: name, modelID: model, account: account), offer.priority)
            }
            .min { $0.priority < $1.priority }?.start
    }

    static func message(for error: Error) -> String {
        (error as? ProviderClientError)?.message ?? error.localizedDescription
    }

    func selectDefaultModel(source: String) async throws -> ProviderRegistry.SelectedModel? {
        let registry = ProviderRegistry.shared
        Log.ui.info("FreeModelStart.begin source=\(source) provider=\(providerID) signedIn=\(account.isSignedIn)")
        if !account.isSignedIn {
            let signedIn = try await account.login(using: SubscriptionAuthorizationPresenter(
                oauth: { await OAuthWebLogin.present(authorizeURL: $0, redirectPrefix: $1) },
                device: { await OAuthWebLogin.presentDevice(authorizeURL: $0, userCode: $1, poll: $2) }
            ))
            guard signedIn else {
                Log.ui.info("FreeModelStart.cancelled source=\(source) provider=\(providerID)")
                return nil
            }
        }
        if registry.canDiscoverModels(id: providerID) { try await registry.refreshModels(id: providerID) }
        let selected = try registry.resolveSelection(ModelSelection(providerID: providerID, modelID: modelID, reasoningEffort: nil))
        try registry.setDefaultModel(selected.selection)
        Log.ui.info("FreeModelStart.selected source=\(source) provider=\(providerID) model=\(modelID)")
        return selected
    }
}

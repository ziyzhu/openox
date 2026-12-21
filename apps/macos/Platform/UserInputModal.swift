import Foundation

@MainActor
enum UserInputModal {
    static func present(_ request: UserInputRequest, accessibilityIdentifier: String) async throws -> [String: String] {
        Log.ui.info("UserInputModal.present id=\(accessibilityIdentifier) fields=\(request.fields.count) link=\(request.link != nil)")
        return try await MacCredentialPrompt.form(request, message: "")
    }
}

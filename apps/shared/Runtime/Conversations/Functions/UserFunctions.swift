import Foundation

extension Conversation {
    public func followUser(intents: JSONValue, purpose: String) async throws -> JSONValue? {
        let parsed = try FollowIntent.parse(intents)
        try await requireApproval(
            action: Actions.userFollow,
            args: ["count": parsed.count],
            purpose: purpose
        )
        publishFollowIntents(parsed)
        Log.session.info("Conversation.follow id=\(id) count=\(parsed.count) purposeChars=\(purpose.count)")
        return nil
    }

    public func chooseUser(body: String, options: [String], purpose: String) async throws -> JSONValue? {
        guard (2...4).contains(options.count),
              options.allSatisfy({ !$0.isEmpty && $0.count <= 80 }),
              Set(options).count == options.count else {
            throw RuntimeError.bridge("ox.user.choose: options must contain 2-4 unique labels")
        }
        try requireInteraction(Actions.userChoose, available: presentsInteractions)
        return try await tracked(Actions.userChoose, .object([
            "body": .string(body),
            "options": .array(options.map(JSONValue.string)),
        ]), purpose: purpose) {
            let answer = await awaitPrompt(prompt: body, options: options, allowsCustomAnswer: true)
            guard answer != Self.abortedAnswer else {
                throw OxFunctionError(code: "cancelled", message: "ox.user.choose: the user stopped before answering.", recovery: "Stop. Do not reopen the choice unless the user asks.")
            }
            return .string(answer)
        }
    }

    public func inputUser(body: String, fields value: JSONValue, link: JSONValue?, purpose: String) async throws -> JSONValue? {
        let request = UserInputRequest(body: body, fields: try UserInputField.parse(value), link: try UserInputLink.parse(link))
        var args: [String: JSONValue] = ["body": .string(body), "fields": value]
        if let link { args["link"] = link }
        try requireInteraction(Actions.userInput, available: presentsInteractions || presentations.userInput != nil)
        return try await tracked(Actions.userInput, .object(args), purpose: purpose) {
            guard let values = await presentInput(request) else {
                Log.session.info("Conversation.inputUser id=\(id) fields=\(request.fields.count) outcome=cancelled")
                throw OxFunctionError(code: "cancelled", message: "ox.user.input: the user cancelled.", recovery: "Stop. Do not reopen the form unless the user asks.")
            }
            return try request.resolve(values, scope: id)
        }
    }

    func requireInteraction(_ action: String, available: Bool) throws {
        guard !available else { return }
        throw OxFunctionError(code: "interaction_required", message: "\(action): this script has no conversation to ask in.", recovery: "Rerun with --conversation <id> to ask in that conversation.")
    }

    func presentInput(_ request: UserInputRequest) async -> [String: String]? {
        let values: [String: String]?
        if let present = presentations.userInput {
            values = try? await present(request)
        } else {
            let answer = await awaitPrompt(prompt: request.body, options: ["Submitted", "Cancelled"], form: request)
            values = request.take().flatMap { answer == "Submitted" ? $0 : nil }
        }
        return values.flatMap { request.isComplete($0) ? $0 : nil }
    }

    public func reportProgress(message: String, purpose: String) async throws -> JSONValue? {
        let trimmed = message.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, trimmed.count <= 2_000 else {
            throw RuntimeError.bridge("ox.user.progress: message must contain 1-2000 characters")
        }
        return try await tracked(Actions.userProgress, .object(["message": .string(trimmed)]), purpose: purpose) {
            try appendReportedProgress(trimmed)
            Log.session.info("Conversation.reportProgress id=\(id) chars=\(trimmed.count)")
            return nil
        }
    }
}

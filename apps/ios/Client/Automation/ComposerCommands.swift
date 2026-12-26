import Foundation
import UIKit
import UniformTypeIdentifiers

extension ClientAutomation {
    @MainActor
    static func handleSetComposerDraft(_ command: PromptRequest, reply: ProfileRPC.Reply) {
        guard let composer else {
            reply.failure("composer unavailable")
            return
        }
        composer.draft = command.prompt
        reply.success()
    }

    @MainActor
    static func handleSetComposerMarkedText(
        _ command: PromptRequest,
        reply: ProfileRPC.Reply
    ) {
        guard let textView = visibleComposerTextViews().first else {
            reply.failure("composer text view unavailable")
            return
        }
        textView.setMarkedText(
            command.prompt,
            selectedRange: NSRange(location: command.prompt.utf16.count, length: 0)
        )
        reply.success()
    }

    @MainActor
    static func handleGetComposerFormatting(_ command: EmptyRequest, reply: ProfileRPC.Reply) {
        let draft = composer?.attributedDraft ?? AttributedString()
        let textViews = visibleComposerTextViews()
            .filter { $0.window != nil && !$0.isHidden && $0.alpha > 0 && $0.text == String(draft.characters) }
        reply.success(ComposerFormattingResult(
            text: String(draft.characters),
            hasForegroundColor: draft.runs.contains { $0.foregroundColor != nil },
            visibleHasOrangeForeground: textViews.contains(where: containsOrangeForeground),
            visibleHasPrimaryForeground: textViews.contains(where: containsPrimaryForeground),
            visibleHasMarkedText: textViews.contains { $0.markedTextRange != nil }
        ))
    }

    @MainActor
    static func visibleComposerTextViews() -> [UITextView] {
        UIApplication.shared.connectedScenes
            .compactMap { $0 as? UIWindowScene }
            .flatMap(\.windows)
            .compactMap { $0.rootViewController?.view }
            .flatMap(textViews)
            .filter { $0.accessibilityIdentifier == A11yID.ConversationControls.input }
    }

    @MainActor
    static func textViews(in view: UIView) -> [UITextView] {
        let current = (view as? UITextView).map { [$0] } ?? []
        return current + view.subviews.flatMap(textViews)
    }

    @MainActor
    static func containsOrangeForeground(in textView: UITextView) -> Bool {
        containsForeground(UIColor.systemOrange, in: textView)
    }

    @MainActor
    static func containsPrimaryForeground(in textView: UITextView) -> Bool {
        containsForeground(Theme.Colors.primary.platformColor, in: textView)
    }

    @MainActor
    static func containsForeground(_ expected: UIColor, in textView: UITextView) -> Bool {
        let range = NSRange(location: 0, length: textView.attributedText.length)
        var found = false
        let expected = expected.resolvedColor(with: textView.traitCollection)
        textView.attributedText.enumerateAttribute(.foregroundColor, in: range) { value, _, stop in
            guard let color = (value as? UIColor)?.resolvedColor(with: textView.traitCollection) else { return }
            var red: CGFloat = 0
            var green: CGFloat = 0
            var blue: CGFloat = 0
            var alpha: CGFloat = 0
            var expectedRed: CGFloat = 0
            var expectedGreen: CGFloat = 0
            var expectedBlue: CGFloat = 0
            var expectedAlpha: CGFloat = 0
            guard color.getRed(&red, green: &green, blue: &blue, alpha: &alpha),
                  expected.getRed(
                    &expectedRed,
                    green: &expectedGreen,
                    blue: &expectedBlue,
                    alpha: &expectedAlpha
                  ),
                  abs(red - expectedRed) < 0.05,
                  abs(green - expectedGreen) < 0.05,
                  abs(blue - expectedBlue) < 0.05 else { return }
            found = true
            stop.pointee = true
        }
        return found
    }

    @MainActor
    static func handleSetPasteboardImage(_ command: EmptyRequest, reply: ProfileRPC.Reply) {
        let renderer = UIGraphicsImageRenderer(size: CGSize(width: 12, height: 12))
        let image = renderer.image { context in
            UIColor.systemOrange.setFill()
            context.fill(CGRect(x: 0, y: 0, width: 12, height: 12))
        }
        guard let data = image.pngData() else {
            reply.failure("image encoding failed")
            return
        }
        UIPasteboard.general.items = [[UTType.png.identifier: data]]
        reply.success()
    }

    @MainActor
    static func handleSetPasteboardRichText(_ command: PromptRequest, reply: ProfileRPC.Reply) {
        let source = NSAttributedString(
            string: command.prompt,
            attributes: [.foregroundColor: UIColor.systemOrange]
        )
        guard let data = try? source.data(
            from: NSRange(location: 0, length: source.length),
            documentAttributes: [.documentType: NSAttributedString.DocumentType.rtf]
        ) else {
            reply.failure("RTF encoding failed")
            return
        }
        UIPasteboard.general.items = [[
            UTType.rtf.identifier: data,
            UTType.plainText.identifier: command.prompt,
        ]]
        reply.success()
    }

    @MainActor
    static func handleStageSharedNote(_ command: PromptRequest, reply: ProfileRPC.Reply) {
        do {
            try SharedNoteInbox.stageForTesting(title: "Shared Note Test", text: command.prompt)
            reply.success()
        } catch {
            reply.failure(error.localizedDescription)
        }
    }

    @MainActor
    static func handleSetEditDraft(_ command: PromptRequest, reply: ProfileRPC.Reply) {
        guard let setEditDraft else {
            reply.failure("editor unavailable")
            return
        }
        setEditDraft(command.prompt)
        reply.success()
    }

}

extension ClientAutomation: RuntimeAutomation {
    static func perform(_ method: ProfileProtocol.Method, params: JSONValue, reply: ProfileRPC.Reply) throws {
        let data = try JSONEncoder().encode(params)
        func decode<T: Decodable>(_ type: T.Type) throws -> T {
            if type == EmptyRequest.self && params != .object([:]) {
                throw RuntimeError.bridge("This method takes no parameters")
            }
            return try JSONDecoder().decode(type, from: data)
        }
        switch method {
        case .getComposerFormatting: handleGetComposerFormatting(try decode(EmptyRequest.self), reply: reply)
        case .setComposerDraft: handleSetComposerDraft(try decode(PromptRequest.self), reply: reply)
        case .setComposerMarkedText: handleSetComposerMarkedText(try decode(PromptRequest.self), reply: reply)
        case .setPasteboardImage: handleSetPasteboardImage(try decode(EmptyRequest.self), reply: reply)
        case .setPasteboardRichText: handleSetPasteboardRichText(try decode(PromptRequest.self), reply: reply)
        case .stageSharedNote: handleStageSharedNote(try decode(PromptRequest.self), reply: reply)
        case .setEditDraft: handleSetEditDraft(try decode(PromptRequest.self), reply: reply)
        default: reply.failure("Method not found", code: -32601)
        }
    }
}

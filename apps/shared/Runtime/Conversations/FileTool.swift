import Foundation

nonisolated final class FileTool: AgentTool, @unchecked Sendable {
    enum Operation: String, CaseIterable, Sendable {
        case read
        case write
        case edit

        var functionName: String { "ox.fs.\(rawValue)" }
    }

    static let functionNames = Set(Operation.allCases.map(\.functionName))

    weak var conversation: Conversation?
    let operation: Operation
    init(conversation: Conversation, operation: Operation) {
        self.conversation = conversation
        self.operation = operation
    }

    var name: String { operation.rawValue }
    var description: String { ModelGuidance.text("tool.\(operation.rawValue)") }
    var parameters: JSONValue { Self.parameters[operation] ?? .object([:]) }
    var executionMode: AgentToolExecutionMode { operation == .read ? .parallel : .sequential }

    private static let parameters: [Operation: JSONValue] = Dictionary(uniqueKeysWithValues: Operation.allCases.map { operation in
        if operation == .write { return (operation, withoutPurpose(ModelGuidance.writeToolParameters)) }
        guard let schema = ModelGuidance.fileSystemSchemas.first(where: { $0.0 == operation.functionName })?.1.objectValue?["inputSchema"] else {
            preconditionFailure("Missing filesystem schema for \(operation.rawValue)")
        }
        return (operation, withoutPurpose(schema))
    })

    private static func withoutPurpose(_ schema: JSONValue) -> JSONValue {
        guard var fields = schema.objectValue, var properties = fields["properties"]?.objectValue else { return schema }
        properties.removeValue(forKey: "purpose")
        fields["properties"] = .object(properties)
        fields["required"] = .array((fields["required"]?.arrayValue ?? []).filter { $0 != .string("purpose") })
        fields.removeValue(forKey: "additionalProperties")
        return .object(fields)
    }

    private func purpose(for path: String) -> String {
        let file = (path as NSString).lastPathComponent
        var label = switch operation {
        case .read: L10n.string("Read \(file)", comment: "Step label for reading a file; the argument is its name.")
        case .write: L10n.string("Write \(file)", comment: "Step label for writing a file; the argument is its name.")
        case .edit: L10n.string("Edit \(file)", comment: "Step label for editing a file; the argument is its name.")
        }
        while label.utf16.count > 80 { label.removeLast() }
        return label
    }

    func execute(toolCallId: String, args: JSONValue) async throws -> ToolResult {
        var fields = (args.objectValue ?? [:]).filter { $0.value != .null }
        let path = fields["path"]?.stringValue ?? ""
        fields["purpose"] = .string(purpose(for: path))
        Log.session.info("tool.\(operation.rawValue) id=\(toolCallId) path=\(LogPrivacy.text(path, limit: 200))")
        return await run(.object(fields))
    }

    @MainActor
    private func run(_ arguments: JSONValue) async -> ToolResult {
        guard let session = conversation else { return ToolResult(text: "Conversation is no longer available", isError: true) }
        let execution = session.beginExecution(source: "")
        let result: ToolResult
        do {
            let value = try await Execution.$currentID.withValue(execution) {
                try await session.fileSystemOperation(name: operation.rawValue, arguments: arguments)
            }
            result = output(value ?? .null, arguments: arguments, activatedSkills: session.executionActivatedSkills(execution))
        } catch {
            let failure = OxFunctionError.from(error)
            result = ToolResult(text: "\(failure.message)\n\(failure.recovery)", diagnosticContent: failure.value, isError: true)
        }
        let text = result.content.compactMap { if case .text(let text) = $0 { text.text } else { nil } }.joined(separator: "\n")
        session.finishExecution(execution, output: text, isError: result.isError)
        return result
    }

    private func output(_ page: JSONValue, arguments: JSONValue, activatedSkills: [ActivatedSkillContext]) -> ToolResult {
        let fields = page.objectValue ?? [:]
        let path = arguments.objectValue?["path"]?.stringValue ?? ""
        switch operation {
        case .write:
            return ToolResult(text: "Successfully wrote to \(path).")
        case .edit:
            let count = arguments.objectValue?["edits"]?.arrayValue?.count ?? 0
            return ToolResult(text: "Successfully replaced \(count) block(s) in \(path).")
        case .read:
            if fields["type"]?.stringValue == "image", let mimeType = fields["mimeType"]?.stringValue,
               let data = fields["data"]?.stringValue.flatMap({ Data(base64Encoded: $0) }) {
                let image = TransientAttachment(kind: .image, mimeType: mimeType, displayName: (path as NSString).lastPathComponent, data: data)
                return ToolResult(text: fields["note"]?.stringValue ?? path, transientAttachments: [image], activatedSkills: activatedSkills)
            }
            if let unsupported = fields["unsupported"]?.stringValue {
                return ToolResult(text: unsupported, activatedSkills: activatedSkills)
            }
            var hints = (fields["diagnostics"]?.arrayValue ?? []).compactMap { $0.objectValue?["message"]?.stringValue }.map { "[\($0)]" }
            if let next = fields["nextOffset"]?.intValue { hints.append("[More lines in file. Use offset=\(next) to continue.]") }
            if let next = fields["nextByteOffset"]?.intValue { hints.append("[More bytes in file. Use byteOffset=\(next) to continue.]") }
            let text = fields["text"]?.stringValue ?? ""
            return ToolResult(text: hints.isEmpty ? text : text + "\n\n" + hints.joined(separator: "\n"), activatedSkills: activatedSkills)
        }
    }
}

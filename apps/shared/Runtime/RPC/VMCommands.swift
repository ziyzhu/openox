import Foundation

extension ProfileProtocol {
    struct VirtualMachineLogRow: Encodable {
        let level: String
        let message: String
    }

    struct VMControlResult: Encodable {
        let value: JSONValue?
        let logs: [VirtualMachineLogRow]?
    }

    @MainActor
    static func handleVMInspect(
        _ command: VMRequest,
        conversationManager: ConversationManager,
        reply: ProfileRPC.Reply
    ) async {
        let session: Conversation?
        switch vmSession(conversationManager, command.sessionId) {
        case .error(let error):
            reply.failure(error)
            return
        case .found(let resolved): session = resolved
        }
        let functionCount = OxFunctionCatalog.build().objectValue?.count ?? 0
        let sessionValue: JSONValue = session.map {
            .object([
                "id": .string($0.id.uuidString),
                "temporary": .bool($0.isTemporary),
            ])
        } ?? .null
        var roots: [String] = []
        if let session {
            do {
                try await session.durablePreparation?.value
                guard let route = session.durableRoute else { throw RuntimeError.bridge("Agent filesystem is unavailable") }
                let listing = try await route.session.host.fileSystem(owner: session, runtime: route.session.runtime,
                    profileID: route.profileID, operation: "list",
                    arguments: .object(["path": .string(""), "purpose": .string("Inspect filesystem"),
                        "limit": .int(100)]), mounts: session.fileSystemMounts)
                roots = listing.objectValue?["items"]?.arrayValue?.compactMap { $0.objectValue?["path"]?.stringValue } ?? []
            } catch {
                reply.failure(error.localizedDescription)
                return
            }
        }
        let value = JSONValue.object([
            "host": .object([
                "kind": .string(Device.hostKind),
                "mode": .string(Device.hostMode),
                "transport": .string("websocket"),
            ]),
            "vm": .object([
                "contract": .string("ox"),
                "engine": .string("javascriptcore"),
                "lifetime": .string("profile"),
                "sessionBinding": .string("conversation"),
                "functionCount": .int(functionCount),
            ]),
            "session": sessionValue,
            "vfsRoots": .array(roots.map(JSONValue.string)),
        ])
        reply.success(VMControlResult(value: value, logs: nil))
    }

    @MainActor
    static func handleVMFunctions(_ command: VMFunctionsRequest, reply: ProfileRPC.Reply) {
        let catalog = OxFunctionCatalog.build()
        let help = OxFunctionCatalog.buildHelpText()
        let value: JSONValue
        if let name = command.function {
            guard let schema = catalog.objectValue?[name], let text = help.objectValue?[name] else {
                reply.failure("unknown VM function: \(name)")
                return
            }
            value = .object(["name": .string(name), "schema": schema, "help": text])
        } else {
            value = .object(["functions": OxFunctionCatalog.buildCompact()])
        }
        reply.success(VMControlResult(value: value, logs: nil))
    }

    @MainActor
    static func handleVMCall(
        _ command: VMCallRequest,
        conversationManager: ConversationManager,
        reply: ProfileRPC.Reply
    ) {
        guard command.arguments.objectValue != nil else {
            reply.failure("VM function arguments must be an object")
            return
        }
        guard OxFunctionCatalog.build().objectValue?[command.function] != nil else {
            reply.failure("unknown VM function: \(command.function)")
            return
        }
        let source = "return await \(command.function)(\(command.arguments.jsonString()));"
        executeVM(
            conversationManager: conversationManager,
            id: reply.id,
            sessionID: command.sessionId,
            source: source,
            logLabel: "call function=\(command.function)",
            reply: reply
        )
    }

    @MainActor
    static func handleVMEval(
        _ command: VMEvalRequest,
        conversationManager: ConversationManager,
        reply: ProfileRPC.Reply
    ) {
        guard !command.script.isEmpty else {
            reply.failure("missing script")
            return
        }
        executeVM(
            conversationManager: conversationManager,
            id: reply.id,
            sessionID: command.sessionId,
            source: command.script,
            logLabel: "eval bytes=\(command.script.utf8.count)",
            reply: reply
        )
    }

    @MainActor
    static func executeVM(
        conversationManager: ConversationManager,
        id: String,
        sessionID: String?,
        source: String,
        logLabel: String,
        reply: ProfileRPC.Reply
    ) {
        let session: Conversation
        switch vmSession(conversationManager, sessionID) {
        case .error(let error):
            reply.failure(error)
            return
        case .found(nil):
            reply.failure("no active VM session")
            return
        case .found(let resolved?): session = resolved
        }
        Log.agent.debug("ProfileProtocol.\(logLabel) id=\(id) session=\(session.id.uuidString)")
        let task = Task { @MainActor in
            do {
                let result = try await session.runDebugSnippet(source)
                reply.success(VMControlResult(
                    value: result.value,
                    logs: result.logs.map { VirtualMachineLogRow(level: $0.level, message: $0.message) }
                ))
            } catch {
                let logs = (error as? VirtualMachine.Error)?.logs ?? []
                reply.failure(error.localizedDescription, data: VMControlResult(
                    value: nil,
                    logs: logs.map { VirtualMachineLogRow(level: $0.level, message: $0.message) }
                ))
            }
        }
        reply.onAbandon = { task.cancel() }
    }

    @MainActor
    private static func vmSession(_ manager: ConversationManager, _ sessionID: String?) -> ConversationLookup {
        guard let sessionID, !sessionID.isEmpty else { return .found(manager.vmScratchConversation()) }
        return resolveSession(manager, sessionID)
    }
}

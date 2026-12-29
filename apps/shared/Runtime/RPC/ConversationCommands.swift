import Foundation

extension ProfileProtocol {
    @MainActor
    static func handleListConversations(
        _ command: EmptyRequest,
        runtime: any ProfileRuntime,
        reply: ProfileRPC.Reply
    ) {
        Task { @MainActor in
            let conversations = conversationRows(await runtime.listConversations())
            Log.agent.debug("ProfileRPC.conversations.list id=\(reply.id) count=\(conversations.count)")
            reply.success(ListConversationsResult(conversations: conversations))
        }
    }

    @MainActor
    static func handleGetConversation(
        _ command: ConversationRequest,
        conversationManager: ConversationManager,
        reply: ProfileRPC.Reply
    ) {
        Task { @MainActor in
            do {
                let session: Conversation?
                if let rawID = command.conversationId.flatMap(UUID.init(uuidString:)) {
                    session = try await conversationManager.loadForClient(rawID)
                } else {
                    switch resolveSession(conversationManager, command.conversationId) {
                    case .found(let resolved): session = resolved
                    case .error(let error):
                        reply.failure(error)
                        return
                    }
                }
                guard let session else {
                    reply.success(GetConversationResult(data: nil))
                    return
                }
                Log.agent.debug("ProfileRPC.conversations.get id=\(reply.id) session=\(session.id)")
                reply.success(GetConversationResult(data: try await ConversationSnapshot(session)))
            } catch { reply.failure(error.localizedDescription) }
        }
    }

    @MainActor
    static func handleOpenConversation(
        _ command: ConversationRequest,
        conversationManager: ConversationManager,
        reply: ProfileRPC.Reply
    ) {
        guard let rawID = command.conversationId.flatMap(UUID.init(uuidString:)) else {
            return reply.failure("provide a full conversation UUID")
        }
        Task { @MainActor in
            do {
                let conversation = try await conversationManager.openForClient(rawID)
                Log.agent.info("ProfileRPC.conversations.open id=\(reply.id) conversation=\(conversation.id)")
                reply.success(GetConversationResult(data: try await ConversationSnapshot(conversation)))
            } catch { reply.failure(error.localizedDescription) }
        }
    }

    @MainActor
    static func handleRespondConversation(
        _ command: RespondConversationRequest,
        runtime: any ProfileRuntime,
        reply: ProfileRPC.Reply
    ) {
        Task { @MainActor in
            do {
                guard let promptID = UUID(uuidString: command.promptId) else {
                    throw ConversationControlError.stalePrompt
                }
                let id = try resolveClientConversationID(runtime.conversations, command.conversationId,
                                                       missing: ConversationControlError.stalePrompt.localizedDescription)
                Log.agent.info("ProfileRPC.conversations.respond id=\(reply.id) conversation=\(id) prompt=\(promptID)")
                let controller = EmbeddedConversationController(runtime: runtime)
                let conversationID = try await controller.respondToPrompt(promptID, in: id, answer: command.answer)
                reply.success(RespondConversationResult(conversationId: conversationID.uuidString, promptId: promptID.uuidString))
            } catch { reply.failure(error.localizedDescription) }
        }
    }

    struct RespondConversationResult: Encodable {
        let conversationId: String
        let promptId: String
    }

    @MainActor
    static func handleNewConversation(
        _ command: NewConversationRequest,
        conversationManager: ConversationManager,
        reply: ProfileRPC.Reply
    ) {
        let agentEndpoint = command.agentEndpoint.flatMap(RemoteAgentDirectory.endpoint(from:))
        if command.agentEndpoint != nil {
            guard let agentEndpoint, RemoteAgentDirectory.shared.agent(for: agentEndpoint) != nil else { return reply.failure("unknown agent: \(command.agentEndpoint ?? "")") }
            guard command.temporary != true else { return reply.failure("remote agents do not run temporary conversations") }
        }
        let selection: (client: any ProviderClient, model: ProviderModel)?
        switch (agentEndpoint == nil ? command.providerId : nil, agentEndpoint == nil ? command.modelId : nil) {
        case (nil, nil):
            selection = nil
        case (let providerId?, let modelId?):
            guard let client = ProviderRegistry.shared.client(id: providerId) else {
                return reply.failure("unknown provider: \(providerId)")
            }
            guard let model = client.models.first(where: { $0.id == modelId }) else {
                return reply.failure("unknown model: \(modelId) for provider \(providerId)")
            }
            selection = (client, model)
        default:
            return reply.failure("provide both providerId and modelId")
        }
        let conversation: Conversation
        if command.temporary == true {
            conversationManager.startNewConversation()
            conversationManager.toggleTemporaryConversation()
            guard let current = conversationManager.current, current.isTemporary else {
                return reply.failure("could not create the requested conversation mode")
            }
            conversation = current
        } else {
            conversation = conversationManager.makeBackgroundConversation()
        }
        if let selection {
            conversation.switchModel(
                to: selection.client,
                model: selection.model,
                selection: ModelSelection(
                    providerID: selection.client.id,
                    modelID: selection.model.id,
                    reasoningEffort: selection.model.selectedReasoningEffort
                )
            )
        }
        if let agentEndpoint {
            guard conversation.selectAgent(agentEndpoint) else { return reply.failure("could not select the agent for this conversation") }
            if let provider = command.providerId, let modelID = command.modelId {
                conversation.selectRemoteModel(RemoteAgentModel(reference: AgentModelReference(provider: provider, id: modelID), name: modelID, reasoning: false))
            }
        } else {
            conversation.selectAgent(nil)
        }
        let model = conversation.remoteAgent.map { binding in binding.model.map { "\($0.provider)/\($0.id)" } ?? "agent default" }
            ?? "\(conversation.modelSelection.providerID):\(conversation.modelSelection.modelID)"
        Task { @MainActor in
            do { try await conversation.durablePreparation?.value } catch { return reply.failure(error.localizedDescription) }
            Log.agent.info("ProfileRPC.conversations.new id=\(reply.id) conversation=\(conversation.id) temporary=\(conversation.isTemporary) model=\(model)")
            reply.success(NewConversationResult(conversationId: conversation.id.uuidString, temporary: conversation.isTemporary, model: model))
        }
    }

    @MainActor
    static func handleSendConversation(
        _ command: SendConversationRequest,
        runtime: any ProfileRuntime,
        reply: ProfileRPC.Reply
    ) {
        if command.attachments?.isEmpty == false || command.skill != nil {
            return handleRichSend(command, runtime: runtime, reply: reply)
        }
        guard !command.text.isEmpty else { return reply.failure("missing text") }
        Task { @MainActor in
            do {
                let id = try resolveClientConversationID(runtime.conversations, command.conversationId,
                                                       missing: "no active conversation; create one with conversations.new")
                Log.agent.info("ProfileRPC.conversations.send id=\(reply.id) conversation=\(id) chars=\(command.text.count) wait=\(command.wait ?? true)")
                let controller = EmbeddedConversationController(runtime: runtime)
                let result = try await controller.sendText(command.text, to: id,
                                                           mode: command.wait == false ? .enqueue : .untilAttention)
                reply.success(SendConversationResult(result))
            } catch { reply.failure(error.localizedDescription) }
        }
    }

    @MainActor
    static func handleStopConversation(
        _ command: ConversationRequest,
        runtime: any ProfileRuntime,
        reply: ProfileRPC.Reply
    ) {
        Task { @MainActor in
            do {
                let id = try resolveClientConversationID(runtime.conversations, command.conversationId, missing: "no active conversation")
                Log.agent.info("ProfileRPC.conversations.stop id=\(reply.id) conversation=\(id)")
                let result = try await EmbeddedConversationController(runtime: runtime).stopConversation(id)
                reply.success(StopConversationResult(conversationId: result.conversationID.uuidString, wasRunning: result.wasRunning))
            } catch { reply.failure(error.localizedDescription) }
        }
    }

    struct NewConversationResult: Encodable {
        let conversationId: String
        let temporary: Bool
        let model: String
    }

    enum ConversationOutcome: String, Encodable {
        case queued, completed, failed, cancelled, needsAttention
    }

    struct SendConversationResult: Encodable {
        let conversationId: String
        let outcome: ConversationOutcome
        var text: String?
        var error: String?

        init(conversationId: String, outcome: ConversationOutcome) {
            self.conversationId = conversationId
            self.outcome = outcome
        }

        init(_ result: ConversationSendResult) {
            switch result.outcome {
            case .queued: self.init(conversationId: result.conversationID.uuidString, outcome: .queued)
            case .observed(let outcome): self.init(conversationId: result.conversationID.uuidString, outcome: outcome)
            }
        }

        init(conversationId: String, outcome: ConversationSubmissionOutcome) {
            switch outcome {
            case .completed(let response):
                self.init(conversationId: conversationId, outcome: .completed)
                text = response
            case .failed(let message):
                self.init(conversationId: conversationId, outcome: .failed)
                error = message
            case .cancelled: self.init(conversationId: conversationId, outcome: ConversationOutcome.cancelled)
            case .needsAttention: self.init(conversationId: conversationId, outcome: ConversationOutcome.needsAttention)
            }
        }
    }

    struct StopConversationResult: Encodable {
        let conversationId: String
        let wasRunning: Bool
    }

    enum ConversationLookup {
        case found(Conversation?)
        case error(String)
    }

    @MainActor
    static func resolveSession(_ manager: ConversationManager, _ sessionId: String?) -> ConversationLookup {
        guard let sessionId, !sessionId.isEmpty else { return .found(manager.current) }
        if let session = manager.debugSession(matching: sessionId) {
            return .found(session)
        }
        return .error("unknown conversation: \(sessionId)")
    }

    @MainActor
    static func resolveClientConversationID(_ manager: ConversationManager, _ sessionId: String?, missing: String) throws -> UUID {
        if let id = sessionId.flatMap(UUID.init(uuidString:)) { return id }
        switch resolveSession(manager, sessionId) {
        case .found(let conversation?): return conversation.id
        case .found(nil): throw RuntimeError.bridge(missing)
        case .error(let error): throw RuntimeError.bridge(error)
        }
    }

    struct GetConversationResult: Encodable {
        let data: ConversationSnapshot?
    }

    @MainActor
    static func handleListProviders(_ command: EmptyRequest, reply: ProfileRPC.Reply) {
        let registry = ProviderRegistry.shared
        let providers = registry.clients.map { client in
            let diagnostics = client.protocolDiagnostics
            return ProviderRow(
                id: client.id,
                displayName: client.displayName,
                regions: client.regions.map(\.rawValue).sorted(),
                supportsTools: client.supportsTools,
                reasoningPolicy: client.reasoningPolicy.rawValue,
                promptCacheRouting: diagnostics.promptCacheRouting,
                maxTokensField: diagnostics.maxTokensField,
                credentialID: client.credentialID,
                endpoint: diagnostics.endpoint,
                models: client.models.map {
                    ModelRow(
                        id: $0.id,
                        providerModelID: $0.wireID,
                        variant: $0.variant?.rawValue,
                        displayName: $0.displayName,
                        maxTokens: $0.maxTokens,
                        maxContext: $0.maxContext,
                        supportsTools: client.supportsTools(for: $0),
                        reasoning: $0.reasoning,
                        reasoningEfforts: $0.reasoningEfforts,
                        selectedReasoningEffort: registry.reasoningEffort(
                            for: $0,
                            in: client.id,
                            region: registry.defaultRegion
                        ),
                        inputModalities: $0.modalities.input.map(\.rawValue).sorted(),
                        outputModalities: $0.modalities.output.map(\.rawValue).sorted(),
                        wireProtocol: client.wireProtocol(for: $0)?.rawValue
                    )
                }
            )
        }
        Log.agent.debug("ProfileRPC.providers.list id=\(reply.id) count=\(providers.count)")
        let selected = registry.defaultModel.map { DefaultModel(providerId: $0.providerID, modelId: $0.modelID) }
        reply.success(ListProvidersResult(region: AppRegion.shared.region.rawValue, providers: providers, defaultModel: selected))
    }

    @MainActor
    static func handleGetLogs(_ command: GetLogsRequest, reply: ProfileRPC.Reply) {
        Task {
            do {
                let limit = command.limit ?? 2_000
                guard (1...2_000).contains(limit),
                      command.cursor.map({ !$0.isEmpty && $0.count <= 2_048 }) ?? true else {
                    reply.failure("logs.list: limit must be 1...2000 and cursor must be a nonempty token.", code: -32602)
                    return
                }
                let fields: [String: String?] = ["level": command.level, "category": command.category,
                                                "query": command.query, "since": command.since]
                let query = try LogQuery(options: .object(fields.compactMapValues { $0.map(JSONValue.string) }))
                let page = try await LogFile.shared.page(in: StorageRoot.shared.scope, limit: limit, cursor: command.cursor, level: query.level,
                                                         category: query.category, query: query.query, since: query.since,
                                                         correlation: LogCorrelation(launch: command.launch, conversation: command.conversation,
                                                                                     request: command.request))
                let formatter = ISO8601DateFormatter()
                formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
                let logs = page.entries.map {
                    DebugLogRow(
                        seq: $0.id,
                        time: formatter.string(from: $0.date),
                        level: $0.level.name,
                        category: $0.category,
                        thread: $0.thread,
                        location: $0.location,
                        message: $0.message,
                        launch: $0.correlation.launch,
                        conversation: $0.correlation.conversation,
                        submission: $0.correlation.submission,
                        turn: $0.correlation.turn,
                        request: $0.correlation.request,
                        error: $0.error
                    )
                }
                reply.success(GetLogsResult(logs: logs, nextCursor: page.nextCursor, hasMore: page.nextCursor != nil))
            } catch {
                reply.failure(error.localizedDescription)
            }
        }
    }

    @MainActor
    static func handleRepositorySaveGate(
        _ command: RepositoryGateRequest,
        conversationManager: ConversationManager,
        reply: ProfileRPC.Reply
    ) {
        guard command.domain == "save", let entered = conversationManager.debugControlRepositorySaveGate(command.action) else {
            reply.failure("expected hold, release, or status for save")
            return
        }
        reply.success(RepositorySaveGateResult(entered: entered))
    }

}

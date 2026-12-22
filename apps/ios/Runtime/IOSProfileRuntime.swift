import Foundation
import UIKit

@MainActor
final class IOSProfileRuntime: ProfileRuntime {
    static let shared = IOSProfileRuntime()

    private let runtime: SharedProfileRuntime
    private var recoveryObservers: [NSObjectProtocol] = []
    private var connectionLifecycleTask: Task<Void, Never>?

    var services: ServiceManager { runtime.services }
    var conversations: ConversationManager { runtime.conversations }
    var state: RuntimeState { runtime.state }
    var executionAvailable: Bool { runtime.executionAvailable }
    var automation: (any RuntimeAutomation.Type)? { ClientAutomation.self }

    convenience init() {
        StorageMigrator.migrateApp()
        self.init(preparedServices: ServiceManager(), presentations: .live)
    }

    convenience init(serviceManager: ServiceManager, presentations: AppPresentations) {
        StorageMigrator.migrateApp()
        serviceManager.reloadPersistedStorage()
        self.init(preparedServices: serviceManager, presentations: presentations)
    }

    private init(preparedServices: ServiceManager, presentations: AppPresentations) {
        runtime = SharedProfileRuntime(
            serviceManager: preparedServices,
            presentations: presentations,
            conversationExecution: IOSConversationExecution(),
            conversationFeedback: IOSConversationFeedback(),
            executionPolicy: { UIApplication.shared.applicationState != .background }
        )
        recoveryObservers = [
            NotificationCenter.default.addObserver(forName: UIApplication.didBecomeActiveNotification, object: nil, queue: .main) { [weak self] _ in
                DurableRuntime.setBackground(false)
                MainActor.assumeIsolated { self?.executionAvailabilityChanged() }
            },
            NotificationCenter.default.addObserver(forName: UIApplication.didEnterBackgroundNotification, object: nil, queue: .main) { [weak self] _ in
                DurableRuntime.setBackground(true)
                Task { await DurableProfileStore.shared.releaseIdleConnections() }
                MainActor.assumeIsolated {
                    self?.executionAvailabilityChanged()
                    self?.conversations.notifyPendingInteractions()
                }
            },
            NotificationCenter.default.addObserver(forName: UIApplication.didReceiveMemoryWarningNotification, object: nil, queue: .main) { [weak self] _ in
                MainActor.assumeIsolated { self?.conversations.releaseInactive() }
            },
        ]
        executionAvailabilityChanged()
    }

    private func executionAvailabilityChanged() {
        conversations.suspendModelPreparation()
        connectionLifecycleTask?.cancel()
        connectionLifecycleTask = Task { [weak self] in
            guard let self, !Task.isCancelled else { return }
            await OpenAIResponsesWebSocketPool.shared.setActivity(executionAvailable ? .foreground : .background)
            guard !Task.isCancelled, executionAvailable else { return }
            conversations.resumeAfterForeground()
        }
    }

    deinit {
        connectionLifecycleTask?.cancel()
        for observer in recoveryObservers { NotificationCenter.default.removeObserver(observer) }
    }

    func listConversations() async -> [ConversationSummary] { await runtime.listConversations() }

    func prepareStorage() async throws {
        try await runtime.prepareStorage()
    }

    func prepare() async throws {
        try await runtime.prepare()
    }
}

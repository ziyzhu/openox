import Foundation

nonisolated struct ConversationUsage: Equatable, Sendable {
    struct Tally: Equatable, Sendable {
        var calls = 0
        var unreported = 0
        var failed = 0
        var input = 0
        var cachedInput = 0
        var cacheWriteInput: Int? = 0
        var output = 0
        var cost: UsageCost.Source?
        var costTotal = 0.0
        var costedCalls = 0

        var reported: Int { calls - unreported }
        var cacheHitRate: Double? { input > 0 ? Double(cachedInput) / Double(input) : nil }
        var costCoverage: CostCoverage {
            guard costedCalls > 0, let cost else { return .unknown }
            return costedCalls == reported ? .complete(costTotal, cost) : .partial(costTotal, cost)
        }

        mutating func add(_ generation: ModelGeneration) {
            calls += 1
            switch generation.outcome {
            case .failed, .cancelled: failed += 1
            case .running, .completed: break
            }
            guard let usage = generation.assistantMessage?.usage, usage.input > 0 || usage.output > 0 else {
                unreported += 1
                return
            }
            input += usage.input
            cachedInput += usage.cachedInput
            cacheWriteInput = cacheWriteInput.flatMap { total in usage.cacheWriteInput.map { total + $0 } }
            output += usage.output
            if let value = usage.cost {
                costTotal += value.total
                costedCalls += 1
                cost = cost == .estimated || value.source == .estimated ? .estimated : .billed
            }
        }
    }

    enum CostCoverage: Equatable, Sendable {
        case unknown
        case partial(Double, UsageCost.Source)
        case complete(Double, UsageCost.Source)
    }

    struct ContextFill: Equatable, Sendable {
        let used: Int
        let limit: Int
        var fraction: Double { min(1, Double(used) / Double(max(1, limit))) }
    }

    let total: Tally
    let models: [(model: String, tally: Tally)]
    let compactions: Int

    static func == (lhs: Self, rhs: Self) -> Bool {
        lhs.total == rhs.total && lhs.compactions == rhs.compactions
            && lhs.models.map(\.model) == rhs.models.map(\.model) && lhs.models.map(\.tally) == rhs.models.map(\.tally)
    }

    init(turns: [Turn]) {
        var total = Tally()
        var byModel: [String: Tally] = [:]
        var order: [String] = []
        var compactions = 0
        for case let .agent(turn, _) in turns {
            for generation in turn.generations {
                total.add(generation)
                if byModel[generation.model] == nil { order.append(generation.model) }
                byModel[generation.model, default: Tally()].add(generation)
            }
            for step in turn.steps {
                if case .contextCompaction = step.kind { compactions += 1 }
            }
        }
        self.total = total
        self.models = order.map { ($0, byModel[$0] ?? Tally()) }
        self.compactions = compactions
    }
}

nonisolated struct ContextLayout: Equatable, Sendable, Decodable {
    enum Category: String, Sendable, Decodable, CaseIterable {
        case system, tools, user, assistant, thinking, toolResults, attachments, summary
    }

    struct Part: Equatable, Sendable, Decodable {
        let label: String
        var tokens: Int
    }

    struct Entry: Equatable, Sendable, Decodable {
        let id: Category
        var tokens: Int
        var parts: [Part]?
    }

    var categories: [Entry]

    var estimatedTotal: Int { categories.reduce(0) { $0 + $1.tokens } }

    func scaled(to measured: Int?) -> ContextLayout {
        let estimate = estimatedTotal
        guard let measured, measured > 0, estimate > 0 else { return self }
        let factor = Double(measured) / Double(estimate)
        func scale(_ value: Int) -> Int { Int((Double(value) * factor).rounded()) }
        var result = self
        result.categories = categories.map { entry in
            var entry = entry
            entry.tokens = scale(entry.tokens)
            entry.parts = entry.parts?.map { Part(label: $0.label, tokens: scale($0.tokens)) }
            return entry
        }
        return result
    }

    static func decode(_ value: JSONValue) throws -> ContextLayout {
        guard let fields = value.objectValue, let categories = fields["categories"]?.arrayValue else {
            throw RuntimeError.bridge("Invalid context layout")
        }
        let entries = categories.compactMap { value -> Entry? in
            guard let data = try? JSONEncoder().encode(value) else { return nil }
            return try? JSONDecoder().decode(Entry.self, from: data)
        }
        return ContextLayout(categories: entries)
    }
}

import Foundation

nonisolated enum OxFunctionCatalog {
    private static let namespaceDescriptions: [(String, String)] = [
        ("conversation", ModelGuidance.text("namespace.conversation")),
        ("provider", ModelGuidance.text("namespace.provider")),
        ("repository", ModelGuidance.text("namespace.repository")),
        ("secret", ModelGuidance.text("namespace.secret")),
        ("service", ModelGuidance.text("namespace.service")),
        ("user", ModelGuidance.text("namespace.user")),
        ("web", ModelGuidance.text("namespace.web")),
        ("fs", ModelGuidance.text("namespace.fs")),
        ("output", ModelGuidance.text("namespace.output")),
        ("skill", ModelGuidance.text("namespace.skill")),
        ("schedule", ModelGuidance.text("namespace.schedule")),
        ("vision", ModelGuidance.text("namespace.vision")),
    ]

    static let all: [OxFunction] = [
        OxProviders.function,
        OxSecret.function,
        OxConversations.function,
        OxActions.function,
        OxWeb.function,
        OxSearch.function,
        OxServices.function,
        OxRepositories.function,
        OxUser.function,
        OxFileSystem.function,
        OxSkills.function,
        OxSchedules.function,
        OxVision.function,
    ]

    private static let catalogEntries: [(String, JSONValue)] =
        all.flatMap { $0.schema() }.map { name, schema in
            (name, name.hasPrefix("ox.fs.") || name == "ox.provider.schema" ? schema : closeInputSchema(schema))
        }

    private static let catalog = Dictionary(uniqueKeysWithValues: catalogEntries)

    private static let summaries: [(name: String, description: String)] = catalogEntries.compactMap { name, schema in
        compactDescription(schema).map { (name, $0) }
    }.sorted { $0.name < $1.name }

    static let searchIndex: JSONValue = {
        let namespaceText = Dictionary(uniqueKeysWithValues: namespaceDescriptions)
        return .array(summaries.map { name, description in
            let fields = catalog[name]?.objectValue
            var text = [fields?["description"]?.stringValue ?? description]
            if let input = fields?["inputSchema"] { appendSearchText(input, to: &text) }
            let parts = name.split(separator: ".")
            let namespace = parts.dropFirst().dropLast().joined(separator: ".")
            let scope = parts.dropFirst().first.map(String.init).flatMap { namespaceText[$0] } ?? ""
            return .object(["name": .string(name), "description": .string(description),
                            "text": .string(text.joined(separator: " ")), "namespaceText": .string(namespace + " " + scope)])
        })
    }()

    private static func appendSearchText(_ schema: JSONValue, to text: inout [String]) {
        guard let fields = schema.objectValue else { return }
        if let description = fields["description"]?.stringValue { text.append(description) }
        if let properties = fields["properties"]?.objectValue {
            for (name, property) in properties where name != "purpose" {
                text.append(name)
                appendSearchText(property, to: &text)
            }
        }
        if let items = fields["items"] { appendSearchText(items, to: &text) }
        if let additional = fields["additionalProperties"] { appendSearchText(additional, to: &text) }
        for key in ["anyOf", "allOf", "oneOf"] {
            for branch in fields[key]?.arrayValue ?? [] { appendSearchText(branch, to: &text) }
        }
    }

    private static func closeInputSchema(_ value: JSONValue) -> JSONValue {
        guard case .object(var entry) = value,
              case .object(var input)? = entry["inputSchema"],
              input["type"]?.stringValue == "object" else { return value }
        var properties = input["properties"]?.objectValue ?? [:]
        properties["purpose"] = .object([
            "type": .string("string"),
            "minLength": .int(1),
            "maxLength": .int(80),
            "description": .string("Short (<10 words) description shown to the user as the step label."),
        ])
        let required = ["purpose"] + (input["required"]?.arrayValue?.compactMap(\.stringValue) ?? []).filter { $0 != "purpose" }
        input["properties"] = .object(properties)
        input["required"] = .array(required.map(JSONValue.string))
        input["additionalProperties"] = .bool(false)
        entry["inputSchema"] = .object(input)
        return .object(entry)
    }

    static func build() -> JSONValue {
        .object(catalog)
    }

    static func buildCompact() -> JSONValue {
        .object(catalog.mapValues(compactingProviderDefinition))
    }

    private static func compactingProviderDefinition(_ value: JSONValue) -> JSONValue {
        if value == ProviderDefinition.schema {
            return .object([
                "type": .string("object"),
                "description": .string("Complete provider definition. Call ox.provider.schema() for its full JSON Schema before creating or editing a definition."),
            ])
        }
        switch value {
        case .object(let fields): return .object(fields.mapValues(compactingProviderDefinition))
        case .array(let items): return .array(items.map(compactingProviderDefinition))
        default: return value
        }
    }

    static func buildHelpText() -> JSONValue {
        .object(Dictionary(uniqueKeysWithValues: catalogEntries.map { name, schema in
            (name, .string(helpText(name: name, schema: schema)))
        }))
    }

    static func buildNamespaceHelpText() -> JSONValue {
        let namespaces = Set(catalogEntries.flatMap { name, _ in
            let parts = name.split(separator: ".")
            return (1..<parts.count).map { parts.prefix($0).joined(separator: ".") }
        })
        return .object(Dictionary(uniqueKeysWithValues: namespaces.map { namespace in
            let lines: [String]
            if namespace == "ox" {
                let functions = catalogEntries.compactMap { name, schema -> String? in
                    guard name.dropFirst(3).contains(".") == false,
                          let description = compactDescription(schema) else { return nil }
                    return "\(name) — \(description)"
                }.sorted()
                lines = functions + namespaceDescriptions.map { "ox.\($0.0) — \($0.1)" }
            } else {
                lines = catalogEntries.compactMap { name, schema -> String? in
                    guard name.hasPrefix(namespace + "."),
                          let description = compactDescription(schema) else { return nil }
                    return "\(name) — \(description)"
                }.sorted()
            }
            return (namespace, .string(([namespace] + lines).joined(separator: "\n")))
        }))
    }

    static func descriptions(excluding: Set<String>) -> String {
        let namespaces = namespaceDescriptions.map { "ox.\($0.0) — \($0.1)" }
        let functions = summaries.filter { !excluding.contains($0.name) }.map { "\($0.name) — \($0.description)" }
        return (namespaces + [""] + functions).joined(separator: "\n")
    }

    private static func compactDescription(_ schema: JSONValue) -> String? {
        guard case .object(let fields) = schema,
              let description = fields["description"]?.stringValue else { return nil }
        let oneLine = description
            .split(whereSeparator: { $0.isWhitespace })
            .joined(separator: " ")
        let summary: String
        let usage = [": `", ": await ", " before calling await ", " with `{"].compactMap { oneLine.range(of: $0)?.lowerBound }.min()
        if let usage {
            summary = String(oneLine[..<usage])
        } else {
            let endings = [". ", "? ", "! "].compactMap { oneLine.range(of: $0)?.lowerBound }
            summary = endings.min().map { String(oneLine[...$0]) } ?? oneLine
        }
        return summary.last.map { ".?!".contains($0) } == true ? summary : "\(summary)."
    }

    private static func helpText(name: String, schema: JSONValue) -> String {
        guard let fields = schema.objectValue else { return name }
        var sections = [name]
        if let description = fields["description"]?.stringValue {
            sections.append(description.split(whereSeparator: { $0.isWhitespace }).joined(separator: " "))
        }
        if let input = fields["inputSchema"] {
            sections.append(schemaText(label: "input", value: input))
        }
        if let output = fields["outputSchema"] {
            sections.append(schemaText(label: "output", value: output))
        }
        return sections.joined(separator: "\n\n")
    }

    private static func schemaText(label: String, value: JSONValue) -> String {
        schemaLines(label: label, value: value, required: true, depth: 0).joined(separator: "\n")
    }

    private static func schemaLines(
        label: String,
        value: JSONValue,
        required: Bool,
        depth: Int
    ) -> [String] {
        guard let fields = value.objectValue else {
            return ["\(String(repeating: "  ", count: depth))\(label): \(value.jsonString(fallback: "unknown"))"]
        }
        let optional = required ? "" : "?"
        let indentation = String(repeating: "  ", count: depth)
        var lines = ["\(indentation)\(label)\(optional): \(schemaSummary(fields))"]
        guard fields["enum"] == nil, fields["const"] == nil else { return lines }

        for keyword in ["oneOf", "anyOf", "allOf"] {
            if let branches = fields[keyword]?.arrayValue {
                for (index, branch) in branches.enumerated() {
                    lines.append(contentsOf: schemaLines(label: "\(keyword)[\(index + 1)]", value: branch, required: true, depth: depth + 1))
                }
            }
        }
        if let excluded = fields["not"] {
            lines.append(contentsOf: schemaLines(label: "not", value: excluded, required: true, depth: depth + 1))
        }
        if let properties = fields["properties"]?.objectValue {
            let requiredKeys = fields["required"]?.arrayValue?.compactMap(\.stringValue) ?? []
            let requiredSet = Set(requiredKeys)
            let keys = requiredKeys + properties.keys.filter { !requiredSet.contains($0) }.sorted()
            for key in keys {
                guard let property = properties[key] else { continue }
                lines.append(contentsOf: schemaLines(
                    label: key,
                    value: property,
                    required: requiredSet.contains(key),
                    depth: depth + 1
                ))
            }
        }
        if let additional = fields["additionalProperties"], additional.objectValue != nil {
            lines.append(contentsOf: schemaLines(label: "*", value: additional, required: true, depth: depth + 1))
        }
        if let items = fields["items"], items.objectValue != nil {
            lines.append(contentsOf: schemaLines(label: "items", value: items, required: true, depth: depth + 1))
        }
        return lines
    }

    private static func schemaSummary(_ fields: [String: JSONValue]) -> String {
        var summary: String
        if let values = fields["enum"]?.arrayValue {
            summary = values.map { $0.jsonString(fallback: "unknown") }.joined(separator: " | ")
        } else if let value = fields["const"] {
            summary = value.jsonString(fallback: "unknown")
        } else if let types = fields["type"]?.arrayValue {
            summary = types.compactMap(\.stringValue).joined(separator: " | ")
        } else {
            summary = fields["type"]?.stringValue ?? (fields["required"] == nil ? "value" : "object")
        }
        if summary == "object", fields["additionalProperties"]?.boolValue == false {
            summary = "exact object"
        }
        if fields["properties"] == nil, let required = fields["required"]?.arrayValue {
            summary += " requiring \(required.compactMap(\.stringValue).joined(separator: ", "))"
        }
        let constraints = schemaConstraints(fields)
        if !constraints.isEmpty { summary += " [\(constraints.joined(separator: ", "))]" }
        if let description = fields["description"]?.stringValue {
            let compact = description.split(whereSeparator: { $0.isWhitespace }).joined(separator: " ")
            if !compact.isEmpty { summary += " — \(compact)" }
        }
        return summary
    }

    private static func schemaConstraints(_ fields: [String: JSONValue]) -> [String] {
        var constraints: [String] = []
        if fields["minLength"] != nil || fields["maxLength"] != nil {
            constraints.append("chars \(range(fields["minLength"], fields["maxLength"]))")
        }
        if fields["minItems"] != nil || fields["maxItems"] != nil {
            constraints.append("items \(range(fields["minItems"], fields["maxItems"]))")
        }
        if fields["minimum"] != nil || fields["maximum"] != nil {
            constraints.append(range(fields["minimum"], fields["maximum"]))
        }
        if fields["uniqueItems"]?.boolValue == true { constraints.append("unique") }
        return constraints
    }

    private static func range(_ minimum: JSONValue?, _ maximum: JSONValue?) -> String {
        let lower = minimum.map { $0.jsonString(fallback: "") } ?? ""
        let upper = maximum.map { $0.jsonString(fallback: "") } ?? ""
        return "\(lower)..\(upper)"
    }

}

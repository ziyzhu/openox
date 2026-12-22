import Foundation

nonisolated enum CanvasServiceCatalog {
    private static let excluded: Set<String> = ["ox.service.attach", "ox.service.detach", "ox.service.listAttached"]

    static let schemas: [String: JSONValue] = {
        var schemas = OxFunctionCatalog.build().objectValue!.filter {
            $0.key.hasPrefix("ox.service.") && !excluded.contains($0.key)
        }
        var invoke = schemas["ox.service.invoke"]!.objectValue!
        var input = invoke["inputSchema"]!.objectValue!
        var properties = input["properties"]!.objectValue!
        properties["pageUrl"] = .object(["type": .string("string"), "description": .string("Optional execution URL override within the service domain.")])
        input["properties"] = .object(properties)
        invoke["inputSchema"] = .object(input)
        invoke["description"] = .string("Invoke an attached service action. HTML uses Ox-managed website routing; session selects account/context and pageUrl optionally selects the destination.")
        schemas["ox.service.invoke"] = .object(invoke)
        return schemas
    }()

    static let help: [String: JSONValue] = schemas.mapValues { .string($0.jsonString()) }

    static func validate(function: String, arguments: JSONValue) throws {
        guard let schema = schemas[function]?.objectValue?["inputSchema"] else {
            throw RuntimeError.bridge("Function unavailable in HTML: \(function)")
        }
        let violations = JSONSchemaValidator.validate(arguments, against: schema, definitions: [:])
        guard violations.isEmpty else {
            throw RuntimeError.bridge("\(function): \(Service.InvokeError.describe(violations))\n\nFull help:\n\(help[function]?.stringValue ?? "")")
        }
    }

    static func script(documentID: UUID) throws -> String {
        guard let url = Bundle.main.url(forResource: "CanvasSDK", withExtension: "js") else {
            throw RuntimeError.bridge("HTML service SDK unavailable")
        }
        let runtime = try String(contentsOf: url, encoding: .utf8)
        let catalog: JSONValue = .object(["schemas": .object(schemas), "help": .object(help)])
        let identity = JSONValue.string(documentID.uuidString).jsonString()
        return "\(runtime)\n(() => { const send = window.webkit.messageHandlers.oxCanvas.postMessage.bind(window.webkit.messageHandlers.oxCanvas); const ox = globalThis.__oxCreateCanvasSDK(\(catalog.jsonString()), args => send({ ...args, documentID: \(identity) })); delete globalThis.__oxCreateCanvasSDK; Object.defineProperty(globalThis, 'ox', { value: ox, writable: false, configurable: false }); })();"
    }
}

extension ServiceOperations {
    func call(function: String, arguments: JSONValue) async throws -> JSONValue? {
        try CanvasServiceCatalog.validate(function: function, arguments: arguments)
        let fields = arguments.objectValue ?? [:]
        let purpose = fields["purpose"]!.stringValue!
        switch function {
        case "ox.service.list":
            return try await listServices(kind: fields["kind"]?.stringValue, action: fields["action"]?.stringValue, purpose: purpose)
        case "ox.service.find":
            return try await findServices(query: fields["query"]?.stringValue ?? "", purpose: purpose)
        case "ox.service.inspect":
            return try await inspectService(domain: fields["domain"]?.stringValue ?? "", cursor: fields["cursor"]?.stringValue, purpose: purpose)
        case "ox.service.validate":
            return try await validateService(domain: fields["domain"]?.stringValue ?? "", purpose: purpose)
        case "ox.service.invoke":
            let (service, actionID) = try await resolveAction(fields["name"]?.stringValue ?? "")
            return try await invokeAction(service: service, actionID: actionID, args: fields["input"], session: fields["session"], pageURL: fields["pageUrl"]?.stringValue, frameID: fields["frameId"]?.stringValue, purpose: purpose)
        case "ox.service.create":
            return try await createService(kind: fields["kind"]?.stringValue ?? "", domain: fields["domain"]?.stringValue ?? "", name: fields["name"]?.stringValue ?? "", endpoint: fields["endpoint"]?.stringValue, transport: fields["transport"]?.stringValue, faviconURL: fields["faviconUrl"], purpose: purpose)
        case "ox.service.update":
            return try await updateService(domain: fields["domain"]?.stringValue ?? "", fields: fields.filter { !["domain", "purpose"].contains($0.key) }, purpose: purpose)
        case "ox.service.delete":
            return try await deleteService(domain: fields["domain"]?.stringValue ?? "", purpose: purpose)
        case "ox.repository.connect":
            return try await connectRepository(origin: fields["origin"]?.stringValue ?? "", commit: fields["commit"]?.stringValue, token: fields["token"].map { SecretReference($0)?.key ?? "" }, purpose: purpose)
        case "ox.repository.conflicts":
            return try await repositoryConflicts(service: fields["service"]?.stringValue, compare: fields["compare"]?.boolValue ?? false, purpose: purpose)
        case "ox.repository.resolve":
            return try await resolveRepositoryConflict(service: fields["service"]?.stringValue ?? "", repository: fields["repository"]?.stringValue ?? "", purpose: purpose)
        case "ox.repository.sync":
            return try await syncRepository(repository: fields["repository"]?.stringValue ?? "", purpose: purpose)
        case "ox.repository.disconnect":
            return try await disconnectRepository(repository: fields["repository"]?.stringValue ?? "", purpose: purpose)
        default: throw RuntimeError.bridge("Function unavailable in HTML: \(function)")
        }
    }
}

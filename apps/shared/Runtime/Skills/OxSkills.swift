import Foundation
import JavaScriptCore

nonisolated enum OxSkills {
    static let function = OxFunction(
        namespace: "skill",
        schema: {
            [
                entry("ox.skill.share", ModelGuidance.text("ox.skill.share"), input: object(["name": name], required: ["name"]), output: skill),
                entry("ox.skill.run", ModelGuidance.text("ox.skill.run"), input: object(["name": name, "script": source, "args": .object([:])], required: ["name", "script"]), output: .object([:])),
            ]
        },
        installNatives: { context, env in
            let share: @convention(block) (String, JSValue) -> JSValue = { name, purpose in
                env.call { try await $0.shareSkill(name: name, purpose: purpose.toString()!) }
            }
            context.setObject(share as AnyObject, forKeyedSubscript: "__nativeSkillShare" as NSString)
        },
        jsFragment: """
          share: (value) => { const options = __oxOptions(value, 'ox.skill.share'); return __nativeSkillShare(String(options.name), String(options.purpose)); },
          run: async (value) => {
            const options = __oxOptions(value, 'ox.skill.run');
            const script = String(options.script);
            if (!script.endsWith('.js') || script.split('/').some(part => !/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(part))) throw new Error('Invalid skill script path');
            const path = 'skills/' + String(options.name) + '/scripts/' + script;
            const chunks = [];
            let offset = 1;
            let characters = 0;
            while (true) {
              const file = await __nativeFS('read', {path, offset, purpose: String(options.purpose)});
              if (typeof file.text !== 'string') throw new Error('Skill script could not be read completely');
              characters += file.text.length;
              if (characters > 524288) throw new Error('Skill script exceeds size limit');
              chunks.push(file.text);
              if (!file.truncated) break;
              if (!Number.isSafeInteger(file.nextOffset) || file.nextOffset <= offset) throw new Error('Skill script could not be read completely');
              offset = file.nextOffset;
            }
            return await new (Object.getPrototypeOf(async function(){}).constructor)('ox', 'args', chunks.join('\\n'))(ox, options.args ?? null);
          }
        """
    )

    private static let name: JSONValue = .object([
        "type": .string("string"),
        "minLength": .int(1),
        "maxLength": .int(200),
    ])
    private static let source: JSONValue = .object([
        "type": .string("string"),
        "minLength": .int(1),
        "maxLength": .int(500),
    ])
    private static let description: JSONValue = .object([
        "type": .string("string"),
        "minLength": .int(1),
        "maxLength": .int(1_000),
    ])
    private static let services: JSONValue = .object([
        "type": .string("array"),
        "items": .object(["type": .string("string"), "minLength": .int(1), "maxLength": .int(500)]),
        "maxItems": .int(50),
        "uniqueItems": .bool(true),
    ])
    private static let skill = object([
        "name": name,
        "description": description,
        "services": services,
        "path": source,
        "source": .object(["type": .array([.string("string"), .string("null")])]),
    ], required: ["name", "description", "services", "path"])

    private static func entry(_ name: String, _ description: String, input: JSONValue, output: JSONValue) -> (String, JSONValue) {
        (name, .object(["description": .string(description), "inputSchema": input, "outputSchema": output]))
    }

    private static func object(_ properties: [String: JSONValue], required: [String] = []) -> JSONValue {
        var schema: [String: JSONValue] = [
            "type": .string("object"),
            "properties": .object(properties),
            "additionalProperties": .bool(false),
        ]
        if !required.isEmpty { schema["required"] = .array(required.map(JSONValue.string)) }
        return .object(schema)
    }
}

import Foundation
import JavaScriptCore

nonisolated enum OxUser {
    static let function = OxFunction(
        namespace: "user",
        schema: {
            [
                (
                    "ox.user.follow",
                    .object([
                        "description": .string(ModelGuidance.text("ox.user.follow")),
                        "inputSchema": .object([
                            "type": .string("object"),
                            "properties": .object([
                                "intents": .object([
                                    "type": .string("array"),
                                    "maxItems": .int(2),
                                    "items": .object([
                                        "type": .string("object"),
                                        "properties": .object([
                                            "kind": .object([
                                                "type": .string("string"),
                                                "enum": .array(["send"].map(JSONValue.string)),
                                            ]),
                                            "label": .object(["type": .string("string"), "maxLength": .int(80)]),
                                            "message": .object(["type": .string("string"), "maxLength": .int(1_000)]),
                                        ]),
                                        "required": .array(["kind", "label", "message"].map(JSONValue.string)),
                                        "additionalProperties": .bool(false),
                                    ]),
                                ]),
                            ]),
                            "required": .array([.string("intents")]),
                            "additionalProperties": .bool(false),
                        ]),
                        "outputSchema": .object(["type": .string("null")]),
                    ])
                ),
                (
                    "ox.user.progress",
                    .object([
                        "description": .string(ModelGuidance.text("ox.user.progress")),
                        "inputSchema": .object([
                            "type": .string("object"),
                            "properties": .object([
                                "message": .object([
                                    "type": .string("string"),
                                    "minLength": .int(1),
                                    "maxLength": .int(2_000),
                                ]),
                            ]),
                            "required": .array([.string("message")]),
                            "additionalProperties": .bool(false),
                        ]),
                        "outputSchema": .object(["type": .string("null")]),
                    ])
                ),
                (
                    "ox.user.choose",
                    .object([
                        "description": .string(ModelGuidance.text("ox.user.choose")),
                        "inputSchema": .object([
                            "type": .string("object"),
                            "properties": .object([
                                "body": .object([
                                    "type": .string("string"),
                                    "minLength": .int(1),
                                    "maxLength": .int(2_000),
                                ]),
                                "options": .object([
                                    "type": .string("array"),
                                    "items": .object([
                                        "type": .string("string"),
                                        "minLength": .int(1),
                                        "maxLength": .int(80),
                                    ]),
                                    "minItems": .int(2),
                                    "maxItems": .int(4),
                                    "uniqueItems": .bool(true),
                                ]),
                            ]),
                            "required": .array([.string("body"), .string("options")]),
                            "additionalProperties": .bool(false),
                        ]),
                        "outputSchema": .object(["type": .string("string")]),
                    ])
                ),
                (
                    "ox.user.input",
                    .object([
                        "description": .string(ModelGuidance.text("ox.user.input")),
                        "inputSchema": .object([
                            "type": .string("object"),
                            "properties": .object([
                                "body": .object(["type": .string("string"), "minLength": .int(1), "maxLength": .int(2_000)]),
                                "fields": .object([
                                    "type": .string("array"),
                                    "minItems": .int(1),
                                    "maxItems": .int(6),
                                    "items": .object([
                                        "type": .string("object"),
                                        "properties": .object([
                                            "name": .object(["type": .string("string"), "pattern": .string("^[A-Za-z][A-Za-z0-9_]{0,39}$")]),
                                            "label": .object(["type": .string("string"), "minLength": .int(1), "maxLength": .int(80)]),
                                            "kind": .object(["type": .string("string"), "enum": .array(["text", "secure", "code"].map(JSONValue.string)),
                                                             "description": .string("Defaults to secure for sensitive or secret fields, otherwise text. code is visible with one-time-code autofill.")]),
                                            "prefill": .object(["type": .string("string"), "maxLength": .int(2_000)]),
                                            "contentType": .object(["type": .string("string"), "enum": .array(["username", "password", "oneTimeCode"].map(JSONValue.string))]),
                                            "sensitive": .object(["type": .string("boolean"), "description": .string("Return a one-time { $secret } reference for this conversation instead of the value.")]),
                                            "serviceID": .object(["type": .string("string"), "minLength": .int(1), "maxLength": .int(300),
                                                                  "description": .string("Service allowed to read a sensitive value or a new secret, such as api:example.com.")]),
                                            "secret": .object(["type": .string("string"), "minLength": .int(1), "maxLength": .int(128),
                                                               "description": .string("Save into this secret key and return { $secret: key, field: name }. Fields sharing a key must be named token, apiKey, or username and password.")]),
                                        ]),
                                        "required": .array(["name", "label"].map(JSONValue.string)),
                                        "additionalProperties": .bool(false),
                                    ]),
                                ]),
                                "link": .object([
                                    "type": .string("object"),
                                    "properties": .object([
                                        "url": .object(["type": .string("string")]),
                                        "label": .object(["type": .string("string"), "minLength": .int(1), "maxLength": .int(40)]),
                                    ]),
                                    "required": .array(["url", "label"].map(JSONValue.string)),
                                    "additionalProperties": .bool(false),
                                    "description": .string("Optional https link shown under the fields, such as where to get an API key."),
                                ]),
                            ]),
                            "required": .array([.string("body"), .string("fields")]),
                            "additionalProperties": .bool(false),
                        ]),
                        "outputSchema": .object([
                            "type": .string("object"),
                            "description": .string("One entry per field name: the text, or a { $secret } reference for sensitive and secret fields."),
                        ]),
                    ])
                ),
            ]
        },
        installNatives: { context, env in
            let follow: @convention(block) (JSValue, String) -> JSValue = { intents, purpose in
                env.call { try await $0.followUser(intents: jsValueToJSON(intents) ?? .null, purpose: purpose) }
            }
            let progress: @convention(block) (String, String) -> JSValue = { message, purpose in
                env.call { try await $0.reportProgress(message: message, purpose: purpose) }
            }
            let choose: @convention(block) (String, JSValue, String) -> JSValue = { body, options, purpose in
                let labels = jsValueToJSON(options)?.arrayValue?.compactMap(\.stringValue) ?? []
                return env.call(suspendingTimeout: true) { try await $0.chooseUser(body: body, options: labels, purpose: purpose) }
            }
            let input: @convention(block) (String, JSValue, JSValue, String) -> JSValue = { body, fields, link, purpose in
                let value = jsValueToJSON(fields) ?? .null
                let linkValue = link.isUndefined || link.isNull ? nil : jsValueToJSON(link)
                return env.call(suspendingTimeout: true) { try await $0.inputUser(body: body, fields: value, link: linkValue, purpose: purpose) }
            }
            context.setObject(input as AnyObject, forKeyedSubscript: "__nativeUserInput" as NSString)
            context.setObject(follow as AnyObject, forKeyedSubscript: "__nativeUserFollow" as NSString)
            context.setObject(progress as AnyObject, forKeyedSubscript: "__nativeUserProgress" as NSString)
            context.setObject(choose as AnyObject, forKeyedSubscript: "__nativeUserChoose" as NSString)
        },
        jsFragment: """
          follow: (value) => { const options = __oxOptions(value, 'ox.user.follow'); return __nativeUserFollow(options.intents, String(options.purpose)); },
          choose: (value) => { const options = __oxOptions(value, 'ox.user.choose'); return __nativeUserChoose(String(options.body), options.options, String(options.purpose)); },
          input: (value) => { const options = __oxOptions(value, 'ox.user.input'); return __nativeUserInput(String(options.body), options.fields, options.link, String(options.purpose)); },
          progress: (value) => { const options = __oxOptions(value, 'ox.user.progress'); return __nativeUserProgress(String(options.message), String(options.purpose)); }
        """
    )
}

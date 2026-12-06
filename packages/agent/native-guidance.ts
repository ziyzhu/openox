import { guidanceTexts } from "./src/core/guidance-texts";
import { executeGuidance, countWords } from "./src/core/tool-prompts";
import { SYSTEM_SKILL_NAMES, RESERVED_SKILL_NAMES } from "@openox/protocol/skills";
import { filesystemContract, filesystemInputs } from "./src/core/filesystem-contract";
import { standardServiceActions } from "./src/functions/service/standard-actions";

const swiftString = (text: string) => JSON.stringify(text).replace(/\\u([0-9a-f]{4})/gi, "\\u{$1}");

export function nativeGuidanceSource() {
  const entries = Object.entries(guidanceTexts).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
    .map(([key, value]) => `        ${swiftString(key)}: ${swiftString(value)},`).join("\n");
  const execute = () => swiftString(executeGuidance({ catalog: "__OX_CATALOG__",
    timeoutSeconds: 999001, maxOutputTokens: 999002, maxFetches: 999004, maxTransientAttachments: 999005 }))
    .replaceAll("__OX_CATALOG__", "\\(catalog)").replaceAll("999001", "\\(timeoutSeconds)")
    .replaceAll("999002", "\\(maxOutputTokens)")
    .replaceAll("999004", "\\(word(maxFetches))").replaceAll("999005", "\\(word(maxTransientAttachments))");
  return `import Foundation

nonisolated enum ModelGuidance {
    static let bundledSkillNames: Set<String> = ${JSON.stringify(SYSTEM_SKILL_NAMES)}
    static let reservedSkillNames: Set<String> = ${JSON.stringify(RESERVED_SKILL_NAMES)}
    static let standardServiceActions: JSONValue = {
        let data = Data(${swiftString(JSON.stringify(standardServiceActions))}.utf8)
        return try! JSONDecoder().decode(JSONValue.self, from: data)
    }()
    static let fileSystemSchemas: [(String, JSONValue)] = {
        let data = Data(${swiftString(JSON.stringify(filesystemContract))}.utf8)
        guard let schemas = try? JSONDecoder().decode(JSONValue.self, from: data).objectValue else {
            preconditionFailure("Invalid agent filesystem schemas")
        }
        return schemas.sorted { $0.key < $1.key }.map { ($0.key, $0.value) }
    }()
    static let writeToolParameters: JSONValue = {
        let data = Data(${swiftString(JSON.stringify(filesystemInputs.write))}.utf8)
        return try! JSONDecoder().decode(JSONValue.self, from: data)
    }()
    private static let texts: [String: String] = [
${entries}
    ]

    static func text(_ key: String) -> String {
        guard let text = texts[key] else { preconditionFailure("Unknown model guidance: \\(key)") }
        return text
    }

    private static let words = ${JSON.stringify(countWords)}

    private static func word(_ value: Int) -> String {
        words.indices.contains(value) ? words[value] : String(value)
    }

    static func execute(catalog: String, timeoutSeconds: Int, maxOutputTokens: Int, maxFetches: Int, maxTransientAttachments: Int) -> String {
        return ${execute()}
    }
}
`;
}

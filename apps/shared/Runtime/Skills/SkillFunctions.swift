import Foundation

extension Conversation {
    public func shareSkill(name: String, purpose: String) async throws -> JSONValue? {
        let args: JSONValue = .object(["name": .string(name)])
        return try await tracked(Actions.skillShare, args, purpose: purpose) {
            try self.requireProfileMutation("ox.skill.share")
            let skill = try await self.skillsMount.entry(named: name).skill
            let saved = try await self.serviceManager.saveLocalSkill(skill, createOnly: true)
            return self.skillResult(saved, source: saved.owner.id)
        }
    }

    private func skillResult(_ skill: Skill, source: String?) -> JSONValue {
        var fields: [String: JSONValue] = [
            "name": .string(skill.name),
            "description": .string(skill.description),
            "services": .array(skill.services.map(JSONValue.string)),
            "path": .string("skills/\(skill.name)/SKILL.md"),
        ]
        if let source { fields["source"] = .string(source) }
        return .object(fields)
    }
}

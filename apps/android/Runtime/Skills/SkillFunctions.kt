package ai.openox.ox.runtime.skills

import ai.openox.ox.diagnostics.OxLog
import ai.openox.ox.runtime.vm.OxFunctionError
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.add
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonArray

internal class SkillFunctions(
    private val skills: Skills,
    private val commit: suspend (writes: Map<String, String>, removes: List<String>) -> Unit,
    private val approve: suspend (conversation: Int, prompt: String) -> Boolean,
) {
    suspend fun call(conversation: Int, name: String, arguments: JsonObject): JsonElement = try {
        when (name) {
            "ox.skill.create" -> {
                val skill = save(
                    SkillFiles.canonicalName(arguments.required("name")),
                    arguments.required("description"), arguments.required("instructions"),
                    (arguments["services"] as? JsonArray).orEmpty().mapNotNull { (it as? JsonPrimitive)?.contentOrNull }, emptyMap(),
                )
                OxLog.info("skill.create", "name" to skill.name, "services" to skill.services.size)
                result(skill, null)
            }
            "ox.skill.copy" -> {
                val source = skills.named(arguments.required("source"))
                val skill = save(SkillFiles.canonicalName(arguments.required("name")), source.description, source.instructions, source.services, skills.resources(source))
                OxLog.info("skill.copy", "source" to source.name, "name" to skill.name)
                result(skill, source.name)
            }
            "ox.skill.delete" -> {
                val skill = skills.named(arguments.required("name"))
                if (skill.owner == SkillOwner.System) throw SkillError("The name /${skill.name} is reserved for a bundled System skill. Copy it to a distinct name to customize.")
                authorize(conversation, "Allow Ox to delete the skill /${skill.name}? This can’t be undone.")
                val files = listOf(SkillFiles.FILE_NAME) + skills.resources(skill).keys
                commit(emptyMap(), files.map { "skills/${skill.name}/$it" })
                OxLog.info("skill.delete", "name" to skill.name, "files" to files.size)
                buildJsonObject {
                    put("name", skill.name)
                    put("path", "skills/${skill.name}/SKILL.md")
                    put("deleted", true)
                }
            }
            else -> throw OxFunctionError("unavailable", "$name is not available on this device yet")
        }
    } catch (error: SkillError) {
        throw OxFunctionError("invalid_arguments", error.message ?: "The skill operation failed")
    }

    private suspend fun save(name: String, description: String, instructions: String, services: List<String>, resources: Map<String, String>): Skill {
        if (skills.exists(name)) throw SkillError("A skill named /$name already exists.")
        val skill = SkillFiles.validated(name, description, instructions, services)
        val prefix = "skills/$name/"
        commit(resources.mapKeys { prefix + it.key } + (prefix + SkillFiles.FILE_NAME to SkillFiles.serialize(skill)), emptyList())
        return skill
    }

    private suspend fun authorize(conversation: Int, prompt: String) {
        if (!approve(conversation, prompt)) throw OxFunctionError("permission_denied", "The user did not allow this skill change. Stop and do not retry unless the user asks")
    }

    private fun result(skill: Skill, source: String?) = buildJsonObject {
        put("name", skill.name)
        put("description", skill.description)
        putJsonArray("services") { skill.services.forEach { add(it) } }
        put("path", "skills/${skill.name}/SKILL.md")
        source?.let { put("source", it) }
    }

    private fun JsonObject.required(key: String): String =
        (this[key] as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull ?: throw OxFunctionError("invalid_arguments", "Provide $key")
}

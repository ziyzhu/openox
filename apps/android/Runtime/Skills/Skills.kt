package ai.openox.ox.runtime.skills

import java.io.File
import kotlinx.serialization.builtins.serializer

data class Skill(val name: String, val description: String, val instructions: String, val services: List<String>, val owner: SkillOwner)

enum class SkillOwner { System, User }

class SkillError(message: String) : Exception(message)

object SkillFiles {
    const val FILE_NAME = "SKILL.md"
    const val MAXIMUM_BYTES = 524_288
    val reservedNames = setOf("authenticate", "checkout", "evolve", "farm", "onboard", "visualize", "manage-providers")

    fun slug(raw: String): String {
        val value = raw.trim().trimStart('/').lowercase()
        if (':' in value) return ""
        return value.replace(Regex("[^a-z0-9]+"), "-").trim('-')
    }

    fun canonicalName(raw: String): String {
        val name = slug(raw)
        if (name.isEmpty() || !localName.matches(name)) throw SkillError("User skill names must use lowercase kebab-case.")
        if (name in reservedNames) throw SkillError("The name /$name is reserved for a bundled System skill. Copy it to a distinct name to customize.")
        return name
    }

    fun serialize(skill: Skill): String {
        val services = if (skill.services.isEmpty()) "" else "\nservices: ${skill.services.joinToString(", ")}"
        val description = kotlinx.serialization.json.Json.encodeToString(String.serializer(), skill.description.split(Regex("\\s+")).filter { it.isNotEmpty() }.joinToString(" "))
        return "---\nname: ${skill.name}\ndescription: $description$services\n---\n\n${skill.instructions.trim()}\n"
    }

    fun validated(name: String, description: String, instructions: String, services: List<String>): Skill {
        val trimmedDescription = description.trim().ifEmpty { throw SkillError("Skill description cannot be empty.") }
        val trimmedInstructions = instructions.trim().ifEmpty { throw SkillError("Skill instructions cannot be empty.") }
        val cleanServices = services.map { it.trim().lowercase() }.filter { it.isNotEmpty() }.distinct()
        val skill = Skill(name, trimmedDescription, trimmedInstructions, cleanServices, SkillOwner.User)
        if (parse(serialize(skill), name, SkillOwner.User) == null || serialize(skill).toByteArray().size > MAXIMUM_BYTES) throw SkillError("The skill package is invalid or too large.")
        return skill
    }
    private val localName = Regex("^[a-z0-9]+(?:-[a-z0-9]+)*$")
    private val serviceName = Regex("^[a-z0-9]+(?:[.:-][a-z0-9]+)*$")

    fun parse(text: String, directoryName: String, owner: SkillOwner): Skill? {
        val normalized = text.replace("\r\n", "\n")
        if (!normalized.startsWith("---\n")) return null
        val content = normalized.removePrefix("---\n")
        val closing = content.indexOf("\n---\n").takeIf { it >= 0 } ?: return null
        val fields = parseFields(content.substring(0, closing)) ?: return null
        val instructions = content.substring(closing + 5).trim()
        val description = fields["description"]?.trim()
        if (!localName.matches(directoryName) || directoryName.length > 100 || fields["name"] != directoryName || description.isNullOrEmpty() || instructions.isEmpty()) return null
        val services = fields["services"]?.split(',')?.map { it.trim() }?.filter { it.isNotEmpty() }.orEmpty()
        if (!services.all(serviceName::matches)) return null
        return Skill(directoryName, description, instructions, services.distinct(), owner)
    }

    private fun parseFields(frontmatter: String): Map<String, String>? {
        val fields = mutableMapOf<String, String>()
        for (line in frontmatter.lines().filter { it.isNotEmpty() }) {
            val colon = line.indexOf(':').takeIf { it >= 0 } ?: return null
            val key = line.substring(0, colon).trim()
            if (key !in setOf("name", "description", "services") || key in fields) return null
            val raw = line.substring(colon + 1).trim()
            fields[key] = if (raw.startsWith("\"")) {
                runCatching { kotlinx.serialization.json.Json.decodeFromString<String>(raw) }.getOrNull() ?: return null
            } else raw
        }
        return fields
    }
}

class Skills(private val system: File, private val profile: File) {
    val all: List<Skill>
        get() {
            val bundled = list(system, SkillOwner.System)
            val reserved = bundled.map { it.name }.toSet()
            return bundled + list(profile, SkillOwner.User).filter { it.name !in reserved }
        }

    val userFacing: List<Skill> get() = all.filter { it.owner != SkillOwner.System }

    fun named(name: String): Skill = all.firstOrNull { it.name == SkillFiles.slug(name) } ?: throw SkillError("No skill named /${SkillFiles.slug(name)} exists.")

    fun resources(skill: Skill): Map<String, String> {
        val root = File(if (skill.owner == SkillOwner.System) system else profile, skill.name)
        return root.walkTopDown().filter { it.isFile && it.name != SkillFiles.FILE_NAME }
            .associate { it.relativeTo(root).invariantSeparatorsPath to it.readText() }
            .filterKeys { path -> path.split('/').let { it.size >= 2 && it[0] in setOf("references", "scripts") } }
    }

    fun exists(name: String): Boolean = File(profile, name).exists()

    private fun list(root: File, owner: SkillOwner): List<Skill> =
        root.listFiles().orEmpty().filter { it.isDirectory }.sortedBy { it.name }.mapNotNull { directory ->
            val file = File(directory, SkillFiles.FILE_NAME).takeIf { it.isFile } ?: return@mapNotNull null
            SkillFiles.parse(file.readText(), directory.name, owner)
        }
}

package ai.openox.ox.runtime.skills

import java.io.File

data class Skill(val name: String, val description: String, val instructions: String, val services: List<String>, val owner: SkillOwner)

enum class SkillOwner { System, User }

object SkillFiles {
    const val FILE_NAME = "SKILL.md"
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

    private fun list(root: File, owner: SkillOwner): List<Skill> =
        root.listFiles().orEmpty().filter { it.isDirectory }.sortedBy { it.name }.mapNotNull { directory ->
            val file = File(directory, SkillFiles.FILE_NAME).takeIf { it.isFile } ?: return@mapNotNull null
            SkillFiles.parse(file.readText(), directory.name, owner)
        }
}

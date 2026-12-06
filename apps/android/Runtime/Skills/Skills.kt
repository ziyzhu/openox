package ai.openox.ox.runtime.skills

import java.io.File
import kotlinx.serialization.builtins.serializer

data class Skill(
    val name: String,
    val description: String,
    val instructions: String,
    val services: List<String>,
    val owner: SkillOwner,
    /** For repository skills: the repository ID, name, and whether it is writable (Local). */
    val repository: Triple<String, String, Boolean>? = null,
    val directory: java.io.File? = null,
) {
    /** iOS SkillOwner.id: system, user, or repository:<id>. */
    val ownerId: String get() = repository?.let { "repository:${it.first}" } ?: if (owner == SkillOwner.System) "system" else "user"
}

enum class SkillOwner { System, User, Repository }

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

    private val localName = Regex("^[a-z0-9]+(?:-[a-z0-9]+)*$")
    private val serviceName = Regex("^[a-z0-9]+(?:[.:-][a-z0-9]+)*$")

    fun parse(text: String, directoryName: String, owner: SkillOwner): Skill? = runCatching { parsed(text, directoryName, owner) }.getOrNull()

    fun parsed(text: String, directoryName: String, owner: SkillOwner = SkillOwner.User): Skill {
        val normalized = text.replace("\r\n", "\n")
        val content = normalized.removePrefix("---\n")
        val closing = content.indexOf("\n---\n").takeIf { normalized.startsWith("---\n") && it >= 0 } ?: throw SkillError("SKILL.md must start with frontmatter between two --- lines.")
        val fields = parseFields(content.substring(0, closing)).orEmpty()
        if (!localName.matches(directoryName) || directoryName.length > 100) throw SkillError("User skill names must use lowercase kebab-case.")
        if (fields["name"] != directoryName) throw SkillError("The frontmatter name must be $directoryName, matching the skill's folder.")
        val description = fields["description"]?.trim()?.takeIf { it.isNotEmpty() } ?: throw SkillError("Skill description cannot be empty.")
        val instructions = content.substring(closing + 5).trim().ifEmpty { throw SkillError("Skill instructions cannot be empty.") }
        val services = fields["services"]?.split(',')?.map { it.trim().lowercase() }?.filter { it.isNotEmpty() }.orEmpty()
        if (!services.all(serviceName::matches)) throw SkillError("Skill services must be a comma-separated list of service domains.")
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

class Skills(private val system: File, private val profile: File, private val repositorySkills: () -> List<Skill> = { emptyList() }) {
    /** One skill per name: System first, then a saved selection or the only candidate, as iOS SkillCatalog. */
    val all: List<Skill> get() = catalog().first

    val conflicts: List<Pair<String, List<Skill>>> get() = catalog().second

    val userFacing: List<Skill> get() = all.filter { it.owner != SkillOwner.System }

    private fun catalog(): Pair<List<Skill>, List<Pair<String, List<Skill>>>> {
        val candidates = list(system, SkillOwner.System) + list(profile, SkillOwner.User) + repositorySkills()
        val selections = selections()
        val grouped = candidates.groupBy { it.name }
        val resolved = mutableListOf<Skill>()
        val conflicts = mutableListOf<Pair<String, List<Skill>>>()
        (grouped.keys + selections.keys).toSortedSet().forEach { name ->
            val options = grouped[name].orEmpty().sortedBy { it.ownerId }
            options.firstOrNull { it.owner == SkillOwner.System }?.let {
                resolved += it
                return@forEach
            }
            val source = selections[name]
            val selected = if (source != null) options.firstOrNull { it.ownerId == source } else options.singleOrNull()
            selected?.let { resolved += it }
            if (options.size > 1 || (source != null && selected == null)) conflicts += name to options
        }
        return resolved to conflicts
    }

    private fun selections(): Map<String, String> {
        val file = File(profile.parentFile, "skill-selections.json").takeIf { it.isFile } ?: return emptyMap()
        val root = runCatching { kotlinx.serialization.json.Json.parseToJsonElement(file.readText()) as kotlinx.serialization.json.JsonObject }.getOrNull() ?: return emptyMap()
        return (root["sources"] as? kotlinx.serialization.json.JsonObject).orEmpty().mapNotNull { (name, value) ->
            (value as? kotlinx.serialization.json.JsonPrimitive)?.takeIf { it.isString }?.content?.let { name to it }
        }.toMap()
    }

    fun named(name: String): Skill = all.firstOrNull { it.name == SkillFiles.slug(name) } ?: throw SkillError("No skill named /${SkillFiles.slug(name)} exists.")

    fun resources(skill: Skill): Map<String, String> {
        val root = skill.directory ?: File(if (skill.owner == SkillOwner.System) system else profile, skill.name)
        return root.walkTopDown().filter { it.isFile && it.name != SkillFiles.FILE_NAME }
            .associate { it.relativeTo(root).invariantSeparatorsPath to it.readText() }
            .filterKeys { path -> path.split('/').let { it.size >= 2 && it[0] in setOf("references", "scripts") } }
    }

    fun exists(name: String): Boolean = File(profile, name).exists()

    fun text(name: String): String? = File(profile, "$name/${SkillFiles.FILE_NAME}").takeIf { it.isFile }?.readText()

    private fun list(root: File, owner: SkillOwner): List<Skill> =
        root.listFiles().orEmpty().filter { it.isDirectory }.sortedBy { it.name }.mapNotNull { directory ->
            val file = File(directory, SkillFiles.FILE_NAME).takeIf { it.isFile } ?: return@mapNotNull null
            SkillFiles.parse(file.readText(), directory.name, owner)
        }
}

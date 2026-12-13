package ai.openox.ox.runtime.skills

import ai.openox.ox.diagnostics.OxLog
import ai.openox.ox.runtime.LocalHost
import ai.openox.ox.runtime.profile.profileFiles
import java.io.File
import kotlinx.serialization.json.add
import kotlinx.serialization.json.addJsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonArray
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
    val all: List<Skill> get() = catalog().skills

    val conflicts: List<SkillCatalog.Conflict> get() = catalog().conflicts

    val userFacing: List<Skill> get() = all.filter { it.owner != SkillOwner.System }

    private fun catalog(): SkillCatalog = SkillCatalog(list(system, SkillOwner.System) + list(profile, SkillOwner.User) + repositorySkills(), selections())

    private fun selections(): Map<String, String> {
        val file = File(profile.parentFile, "skill-selections.json").takeIf { it.isFile } ?: return emptyMap()
        return runCatching { selectionsJson.decodeFromString(SkillSelections.serializer(), file.readText()) }.getOrNull()?.takeIf { it.version == 1 }?.sources.orEmpty()
    }

    fun named(name: String): Skill = catalog().skill(SkillFiles.slug(name))

    fun resources(skill: Skill): Map<String, String> {
        val root = skill.directory ?: File(if (skill.owner == SkillOwner.System) system else profile, skill.name)
        return root.walkTopDown().filter { it.isFile && it.name != SkillFiles.FILE_NAME }
            .associate { it.relativeTo(root).invariantSeparatorsPath to it.readText() }
            .filterKeys { path -> path.split('/').let { it.size >= 2 && it[0] in setOf("references", "scripts") } }
    }

    private val selectionsJson = kotlinx.serialization.json.Json { ignoreUnknownKeys = true }

    fun exists(name: String): Boolean = File(profile, name).exists()

    fun text(name: String): String? = File(profile, "$name/${SkillFiles.FILE_NAME}").takeIf { it.isFile }?.readText()

    private fun list(root: File, owner: SkillOwner): List<Skill> =
        root.listFiles().orEmpty().filter { it.isDirectory }.sortedBy { it.name }.mapNotNull { directory ->
            val file = File(directory, SkillFiles.FILE_NAME).takeIf { it.isFile } ?: return@mapNotNull null
            SkillFiles.parse(file.readText(), directory.name, owner)
        }
}

/** Writes a Profile skill and its resources in one file batch, as iOS ProfileRepository.saveSkill. */
internal suspend fun LocalHost.saveSkill(skill: Skill, replacing: String? = null, resources: Map<String, String>? = null): Skill {
    val name = SkillFiles.canonicalName(skill.name)
    val replaced = replacing?.let(SkillFiles::canonicalName)
    val existing = profileFiles("skills/$name/")
    if (existing.isNotEmpty() && replaced != name) throw SkillError("A skill named /$name already exists.")
    val saved = skill.copy(name = name, owner = SkillOwner.User, repository = null, directory = null)
    val files = resources ?: replaced?.let { skills.resources(skills.named(it)) }.orEmpty()
    SkillResources.validate(saved, files)
    val prefix = "skills/$name/"
    val writes = files.mapKeys { prefix + it.key } + (prefix + SkillFiles.FILE_NAME to SkillFiles.serialize(saved))
    var removes = existing.map { it.path }.filter { it !in writes }
    if (replaced != null && replaced != name) {
        val source = profileFiles("skills/$replaced/")
        if (source.isEmpty()) throw SkillError("No skill named /$replaced exists.")
        removes = removes + source.map { it.path }
    }
    commitSkillFiles(writes, removes)
    OxLog.info("ProfileRepository.saveSkill", "profile" to profileId, "name" to name, "replacing" to (replaced ?: "-"), "files" to writes.size, "removed" to removes.size)
    return saved
}

internal suspend fun LocalHost.commitSkillFiles(writes: Map<String, String>, removes: List<String>) {
    runtime.command(buildJsonObject {
        put("action", "fileBatch")
        putJsonArray("writes") {
            writes.toSortedMap().forEach { (path, text) ->
                addJsonObject {
                    put("path", path)
                    put("text", text)
                }
            }
        }
        putJsonArray("removes") { removes.distinct().sorted().forEach { add(it) } }
    })
}

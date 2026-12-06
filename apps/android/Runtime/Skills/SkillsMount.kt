package ai.openox.ox.runtime.skills

import ai.openox.ox.diagnostics.OxLog
import ai.openox.ox.runtime.services.repository.shareSkill
import ai.openox.ox.runtime.vm.OxFunctionError
import kotlinx.coroutines.sync.withLock
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

/** Skill semantics for `ox.fs` paths under `skills/`, matching iOS SkillsMount and FileSystemFunctions. */
internal class SkillsMount(
    private val skills: Skills,
    private val commit: suspend (writes: Map<String, String>, removes: List<String>) -> Unit,
) {
    /** Validates SKILL.md content before ox.fs.write stores it. */
    fun requireValid(path: String, content: String) {
        val name = skillFileName(path) ?: return
        try {
            SkillFiles.parsed(content, name)
        } catch (error: SkillError) {
            throw invalid(error)
        }
    }

    /** Validates an edited SKILL.md, restoring the previous text when the edit broke it. */
    suspend fun requireValidEdit(path: String, previous: String?) {
        val name = skillFileName(path) ?: return
        val edited = skills.text(name) ?: return
        try {
            SkillFiles.parsed(edited, name)
        } catch (error: SkillError) {
            if (previous != null) commit(mapOf("skills/$name/${SkillFiles.FILE_NAME}" to previous), emptyList())
            throw invalid(error)
        }
    }

    fun previousText(path: String): String? = skillFileName(path)?.let(skills::text)

    /** Copies a whole skill, including System skills, to a new Profile-owned name. Returns null for non-skill copies. */
    suspend fun copy(from: String, to: String): JsonElement? {
        val source = skillDirectoryName(from) ?: return null
        val raw = skillDirectoryName(to) ?: return null
        try {
            val name = SkillFiles.canonicalName(raw)
            if (name != raw) throw SkillError("User skill names must use lowercase kebab-case.")
            if (name == source || skills.exists(name) || skills.all.any { it.name == name }) throw SkillError("A skill named /$name already exists.")
            val skill = skills.named(source)
            val resources = skills.resources(skill)
            val copied = skill.copy(name = name, owner = SkillOwner.User, repository = null, directory = null)
            val prefix = "skills/$name/"
            commit(resources.mapKeys { prefix + it.key } + (prefix + SkillFiles.FILE_NAME to SkillFiles.serialize(copied)), emptyList())
            OxLog.info("fs.skill.copy", "source" to source, "name" to name, "services" to skill.services.size, "files" to resources.size + 1)
            return buildJsonObject {
                put("path", "skills/$name")
                put("name", name)
                put("type", "directory")
                put("size", null as Long?)
                put("mtimeMs", null as Long?)
                put("cloud", null as String?)
            }
        } catch (error: SkillError) {
            throw if (error.message?.startsWith("A skill named") == true) {
                OxFunctionError("already_exists", "${error.message} Use ox.fs.ls on skills and choose a distinct name; do not overwrite another skill.")
            } else invalid(error)
        }
    }

    private fun invalid(error: SkillError) = OxFunctionError("invalid_argument", "${error.message} $RECOVERY")

    private companion object {
        const val RECOVERY = "Write skills/<name>/SKILL.md starting with ---, then name matching the folder, description, and optional services lines, then ---, then the instructions. For edits, read the file again and build a unique replacement."
        val SKILL_FILE = Regex("^skills/([^/]+)/SKILL\\.md$")
        val SKILL_DIRECTORY = Regex("^skills/([^/]+)/?$")

        fun normalized(path: String) = path.trim().trimStart('/').removePrefix("./")
        fun skillFileName(path: String) = SKILL_FILE.find(normalized(path))?.groupValues?.get(1)
        fun skillDirectoryName(path: String) = SKILL_DIRECTORY.find(normalized(path))?.groupValues?.get(1)
    }
}

/** ox.skill.share: the resolved skill becomes a Local repository skill. */
internal suspend fun ai.openox.ox.runtime.LocalHost.shareSkillToLocal(name: String): Skill {
    val skill = skills.named(name)
    val resources = skills.resources(skill)
    repository.lock.withLock { repository.shareSkill(skill.copy(owner = SkillOwner.User, repository = null, directory = null), resources) }
    repository.monoRepository()
    return skills.all.firstOrNull { it.name == skill.name && it.repository?.first == ai.openox.ox.runtime.services.repository.Repository.LOCAL_ID }
        ?: repository.catalog.skills.first { it.name == skill.name && it.repository?.first == ai.openox.ox.runtime.services.repository.Repository.LOCAL_ID }
}

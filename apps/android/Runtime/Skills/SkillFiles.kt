package ai.openox.ox.runtime.skills

/** Skill resource rules shared by packages and the Profile, as iOS SkillFiles+Resources. */
object SkillResources {
    const val MAXIMUM_FILES = 64

    /** references/… or scripts/….js with safe path components, as iOS SkillFiles.isResourcePath. */
    fun isResourcePath(path: String): Boolean {
        val parts = path.split("/")
        return parts.size >= 2 && parts[0] in setOf("references", "scripts") &&
            parts.drop(1).all { SAFE_COMPONENT.matches(it) } && (parts[0] != "scripts" || path.endsWith(".js"))
    }

    /** Checks a skill and its resources fit Ox's limits, as iOS SkillFiles.validate. */
    fun validate(skill: Skill, resources: Map<String, String>) {
        val text = SkillFiles.serialize(skill)
        if (SkillFiles.parse(text, skill.name, SkillOwner.User) == null) throw SkillError("This package doesn't contain a valid SKILL.md.")
        if (!resources.keys.all(::isResourcePath) || resources.size >= MAXIMUM_FILES ||
            resources.keys.any { path -> resources.keys.any { it.startsWith("$path/") } } ||
            resources.values.sumOf { it.toByteArray().size } + text.toByteArray().size > SkillFiles.MAXIMUM_BYTES
        ) throw SkillError("This skill includes additional files that Ox doesn't support yet.")
    }

    private val SAFE_COMPONENT = Regex("^[a-zA-Z0-9][a-zA-Z0-9._-]*$")
}

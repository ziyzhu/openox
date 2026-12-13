package ai.openox.ox.runtime.skills

import kotlinx.serialization.Serializable

enum class SkillOwner { System, User, Repository }

@Serializable
data class SkillSelections(val version: Int = 1, val sources: Map<String, String> = emptyMap())

class SkillCatalog(candidates: List<Skill>, selections: Map<String, String>) {
    data class Conflict(val name: String, val candidates: List<Skill>, val selectedSourceID: String?) {
        val id: String get() = name
    }

    val skills: List<Skill>
    val conflicts: List<Conflict>

    init {
        val grouped = candidates.groupBy { it.name }
        val resolved = mutableListOf<Skill>()
        val found = mutableListOf<Conflict>()
        (grouped.keys + selections.keys).toSortedSet().forEach { name ->
            val options = grouped[name].orEmpty().sortedBy { it.ownerId }
            options.firstOrNull { it.owner == SkillOwner.System }?.let {
                resolved += it
                return@forEach
            }
            val source = selections[name]
            val selected = if (source != null) options.firstOrNull { it.ownerId == source } else options.singleOrNull()
            selected?.let { resolved += it }
            if (options.size > 1 || (source != null && selected == null)) found += Conflict(name, options, selected?.ownerId)
        }
        skills = resolved
        conflicts = found
    }

    fun skill(named: String): Skill = skills.firstOrNull { it.name == named }
        ?: if (conflicts.any { it.name == named }) throw SkillError("Choose a source for /$named in Skills before using it.") else throw SkillError("No skill named /$named exists.")
}

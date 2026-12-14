package ai.openox.ox.runtime.skills

import ai.openox.ox.runtime.LocalHost
import ai.openox.ox.runtime.services.repository.Repository
import ai.openox.ox.runtime.services.repository.shareSkill
import kotlinx.coroutines.sync.withLock
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.add
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonArray

internal suspend fun LocalHost.shareSkillToLocal(name: String): Skill {
    val skill = skills.named(name)
    val resources = skills.resources(skill)
    repository.lock.withLock { repository.shareSkill(skill.copy(owner = SkillOwner.User, repository = null, directory = null), resources) }
    repository.monoRepository()
    return skills.all.firstOrNull { it.name == skill.name && it.repository?.first == Repository.LOCAL_ID }
        ?: repository.catalog.skills.first { it.name == skill.name && it.repository?.first == Repository.LOCAL_ID }
}

fun skillResult(skill: Skill, source: String?): JsonObject = buildJsonObject {
    put("name", skill.name)
    put("description", skill.description)
    putJsonArray("services") { skill.services.forEach { add(it) } }
    put("path", "skills/${skill.name}/SKILL.md")
    source?.let { put("source", it) }
}

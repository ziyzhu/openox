package ai.openox.ox.runtime.files

import ai.openox.ox.runtime.skills.SkillResources

object VirtualFileSystem {
    val hostRoots = listOf("MEMORY.md", "artifacts", "skills", "repositories", "conversations", "tmp")
    const val MAXIMUM_READ_BYTES = FileLimits.TEXT_BYTES
    const val MAXIMUM_SEARCH_FILES = 1_000
    private val skillName = Regex("^[a-z0-9]+(?:-[a-z0-9]+)*$")

    sealed class Location(val path: String, val isDirectory: Boolean, val area: Area) {
        data object Root : Location(".", true, Area.Root)
        data object Memory : Location("MEMORY.md", false, Area.Memory)
        data object Artifacts : Location("artifacts", true, Area.Artifacts)
        data class Artifact(val name: String) : Location("artifacts/$name", false, Area.Artifacts)
        data class Resource(val resourcePath: String) : Location(resourcePath, false, Area.Resources)
        data object Skills : Location("skills", true, Area.Skills)
        data class Skill(val name: String) : Location("skills/$name", true, Area.Skills)
        data class SkillFile(val name: String) : Location("skills/$name/SKILL.md", false, Area.Skills)
        data class SkillDirectory(val name: String, val relative: String) : Location("skills/$name/$relative", true, Area.Skills)
        data class SkillResource(val name: String, val relative: String) : Location("skills/$name/$relative", false, Area.Skills)
        data object Repositories : Location("repositories", true, Area.Repositories)
        data class Repository(val id: String) : Location("repositories/$id", true, Area.Repositories)
        data class RepositoryItem(val id: String, val components: List<String>) : Location("repositories/$id/${components.joinToString("/")}", false, Area.Repositories)
        data object Conversations : Location("conversations", true, Area.Conversations)
        data class Conversation(val id: Int) : Location("conversations/$id", true, Area.Conversations)
        data class ConversationMetadata(val id: Int) : Location("conversations/$id/conversation.json", false, Area.Conversations)
        data class ConversationTurns(val id: Int) : Location("conversations/$id/turns.jsonl", false, Area.Conversations)
        data object Files : Location("mounts", true, Area.Files)
        data class DeviceFolder(val id: String) : Location("mounts/$id", true, Area.DeviceFolder(id))
        data class DeviceItem(val id: String, val components: List<String>) : Location("mounts/$id/${components.joinToString("/")}", false, Area.DeviceFolder(id))
    }

    sealed interface Area {
        data object Root : Area
        data object Memory : Area
        data object Artifacts : Area
        data object Resources : Area
        data object Skills : Area
        data object Repositories : Area
        data object Conversations : Area
        data object Files : Area
        data class DeviceFolder(val id: String) : Area
    }

    sealed class Error(message: String) : Exception(message) {
        class InvalidPath(path: String) : Error("Invalid Profile file path: $path")
        class NotDirectory(path: String) : Error("Not a directory: $path")
        class NotFile(path: String) : Error("Not a file: $path")
        class UnsupportedMutation(path: String) : Error("This operation isn't supported for $path.")
        class NotEmpty(path: String) : Error("Directory is not empty: $path")
        class CrossFolderTransfer(path: String) : Error("Moves and copies must stay within one chosen folder: $path")
        class IntoSourceTree(path: String) : Error("Cannot move or copy into the source tree: $path")
    }

    fun location(rawPath: String, defaultRoot: Boolean = false, resources: ReadOnlyFiles? = null): Location {
        val path = rawPath.trim()
        if (defaultRoot && (path.isEmpty() || path == ".")) return Location.Root
        if (path.isEmpty() || path.startsWith("/") || path.endsWith("/") || '\\' in path) throw Error.InvalidPath(rawPath)
        val parts = path.split('/').toMutableList()
        if (parts[0] == "history" || parts[0] == "chats") parts[0] = "conversations"
        if (parts[0] == "files") parts[0] = "mounts"
        if (parts.any { it.isEmpty() || it == "." || it == ".." }) throw Error.InvalidPath(rawPath)
        if (resources?.owns(path) == true) return Location.Resource(path)
        fun skill(name: String) = name.takeIf(skillName::matches) ?: throw Error.InvalidPath(rawPath)
        fun conversation(id: String) = id.toIntOrNull()?.takeIf { it > 0 } ?: throw Error.InvalidPath(rawPath)
        val root = parts[0]
        val count = parts.size
        return when {
            parts == listOf("MEMORY.md") -> Location.Memory
            parts == listOf("artifacts") -> Location.Artifacts
            count == 2 && root == "artifacts" -> Location.Artifact(parts[1].also { FileStore.validatedFilename(it) })
            parts == listOf("skills") -> Location.Skills
            count == 2 && root == "skills" -> Location.Skill(skill(parts[1]))
            count == 3 && root == "skills" && parts[2] == "SKILL.md" -> Location.SkillFile(skill(parts[1]))
            count >= 3 && root == "skills" -> {
                val name = skill(parts[1])
                val relative = parts.drop(2).joinToString("/")
                when {
                    relative == "references" || relative == "scripts" -> Location.SkillDirectory(name, relative)
                    SkillResources.isResourcePath(relative) || SkillResources.isResourcePath("$relative/file.js") -> Location.SkillResource(name, relative)
                    else -> throw Error.InvalidPath(rawPath)
                }
            }
            parts == listOf("repositories") -> Location.Repositories
            count == 2 && root == "repositories" -> Location.Repository(parts[1])
            count > 2 && root == "repositories" -> Location.RepositoryItem(parts[1], parts.drop(2))
            parts == listOf("conversations") -> Location.Conversations
            count == 2 && root == "conversations" -> Location.Conversation(conversation(parts[1]))
            count == 3 && root == "conversations" && parts[2] == "conversation.json" -> Location.ConversationMetadata(conversation(parts[1]))
            count == 3 && root == "conversations" && parts[2] == "turns.jsonl" -> Location.ConversationTurns(conversation(parts[1]))
            parts == listOf("mounts") -> Location.Files
            count == 2 && root == "mounts" -> Location.DeviceFolder(parts[1])
            count > 2 && root == "mounts" -> Location.DeviceItem(parts[1], parts.drop(2))
            else -> throw Error.InvalidPath(rawPath)
        }
    }
}

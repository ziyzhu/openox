package ai.openox.ox.runtime.profile

import ai.openox.ox.runtime.storage.AppStoragePaths
import java.io.File
import java.time.Instant
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json

data class Profile(val id: String, val name: String, val location: Location, val root: File, val createdAt: Instant, val version: String) {
    enum class Location(val label: String) { Local("local"), External("external") }

    val stateRoot: File get() = File(root, AppStoragePaths.PROFILE_STATE)
}

@Serializable
data class ProfileConfig(val id: String, val createdAt: String, val version: String, val contentDirectory: String? = null)

object ProfileIO {
    const val CONFIG_NAME = "profile.json"
    const val CURRENT_VERSION = "2026-11-29-authenticate-skill"
    const val DEFAULT_NAME = "Personal"
    private val json = Json {
        ignoreUnknownKeys = true
        prettyPrint = true
        encodeDefaults = false
    }

    fun readConfig(folder: File): ProfileConfig? =
        runCatching { json.decodeFromString(ProfileConfig.serializer(), File(folder, CONFIG_NAME).readText()) }.getOrNull()

    fun writeConfig(config: ProfileConfig, folder: File) {
        folder.mkdirs()
        val staged = File(folder, "$CONFIG_NAME.tmp")
        staged.writeText(json.encodeToString(ProfileConfig.serializer(), config) + "\n")
        if (!staged.renameTo(File(folder, CONFIG_NAME))) throw IllegalStateException("Could not save the Profile")
    }

    fun profile(folder: File): Profile? {
        val config = readConfig(folder) ?: return null
        val root = config.contentDirectory?.let(::File) ?: folder
        if (!root.isDirectory) return null
        return Profile(config.id, folder.name, if (config.contentDirectory == null) Profile.Location.Local else Profile.Location.External, root, Instant.parse(config.createdAt), config.version)
    }

    fun create(paths: AppStoragePaths, id: String, name: String = DEFAULT_NAME): Profile {
        val folder = uniqueFolder(paths, cleanName(name))
        writeConfig(ProfileConfig(id, Instant.now().toString(), CURRENT_VERSION), folder)
        return profile(folder)!!
    }

    fun rename(paths: AppStoragePaths, profile: Profile, name: String): Profile {
        val clean = cleanName(name)
        if (clean == profile.name) return profile
        val destination = File(paths.profiles, clean)
        if (profile.location == Profile.Location.External) {
            val marker = paths.profiles.listFiles().orEmpty().firstOrNull { readConfig(it)?.id == profile.id } ?: error("Could not rename the Profile")
            if (destination.exists()) throw IllegalArgumentException("A Profile named “$clean” already exists. Choose a different name.")
            if (!marker.renameTo(destination)) error("Could not rename the Profile")
            return profile.copy(name = clean)
        }
        if (destination.exists()) throw IllegalArgumentException("A Profile named “$clean” already exists. Choose a different name.")
        if (!profile.root.renameTo(destination)) throw IllegalStateException("Could not rename the Profile")
        return profile.copy(name = clean, root = destination)
    }

    fun cleanName(name: String): String = name.split('/', ':').joinToString(" ").trim().ifEmpty { "Default" }

    private fun uniqueFolder(paths: AppStoragePaths, name: String): File =
        generateSequence(1) { it + 1 }.map { index -> File(paths.profiles, if (index == 1) name else "$name $index") }.first { !it.exists() }
}

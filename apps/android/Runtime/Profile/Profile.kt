package ai.openox.ox.runtime.profile

import java.io.File
import java.time.Instant
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json

data class Profile(val id: String, val name: String, val location: Location, val root: File, val createdAt: Instant, val version: String) {
    enum class Location(val label: String) { Local("local") }
}

@Serializable
data class ProfileConfig(val id: String, val createdAt: String, val version: String, val name: String? = null)

object ProfileIO {
    const val CONFIG_NAME = "profile.json"
    const val CURRENT_VERSION = "2026-11-29-authenticate-skill"
    const val DEFAULT_NAME = "Personal"
    private val json = Json {
        ignoreUnknownKeys = true
        prettyPrint = true
        encodeDefaults = true
    }

    fun open(root: File, id: String): Profile {
        val file = File(root, ".ox/$CONFIG_NAME")
        val config = runCatching { json.decodeFromString(ProfileConfig.serializer(), file.readText()) }.getOrNull()?.takeIf { it.id == id }
            ?: ProfileConfig(id, Instant.now().toString(), CURRENT_VERSION, DEFAULT_NAME).also { write(root, it) }
        return Profile(config.id, config.name ?: DEFAULT_NAME, Profile.Location.Local, root, Instant.parse(config.createdAt), config.version)
    }

    fun rename(profile: Profile, name: String): Profile {
        val config = ProfileConfig(profile.id, profile.createdAt.toString(), profile.version, name)
        write(profile.root, config)
        return profile.copy(name = name)
    }

    private fun write(root: File, config: ProfileConfig) {
        val directory = File(root, ".ox").apply { mkdirs() }
        val staged = File(directory, "$CONFIG_NAME.tmp")
        staged.writeText(json.encodeToString(ProfileConfig.serializer(), config) + "\n")
        if (!staged.renameTo(File(directory, CONFIG_NAME))) throw IllegalStateException("Could not save the Profile")
    }
}

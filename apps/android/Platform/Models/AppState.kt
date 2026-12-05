package ai.openox.ox.platform.models

import ai.openox.ox.runtime.storage.AppStoragePaths
import java.io.File
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json

@Serializable
data class AppState(
    val format: Int = 1,
    val onboarded: Boolean = false,
    val memoryIntentDisplays: Int = 0,
    val activeProfileID: String? = null,
    val chatGPTAgentHostID: String? = null,
    val region: String? = null,
    val whatsNewSeenVersion: String? = null,
    val websiteDataProfileID: String? = null,
    val profileConfiguration: Boolean? = null,
) {
    fun validate() {
        val valid = format == 1 && memoryIntentDisplays in 0..3 &&
            (region == null || region in setOf("global", "china")) &&
            (chatGPTAgentHostID == null || chatGPTAgentHostID.length in 1..500) &&
            (whatsNewSeenVersion == null || whatsNewSeenVersion.length in 1..32)
        if (!valid) throw IllegalStateException("Stored app state data is not compatible with this version of Ox.")
    }

    fun save(file: File) {
        validate()
        file.writeAtomically(storageJson.encodeToString(serializer(), this))
    }

    companion object {
        fun load(file: File): AppState = storageJson.decodeFromString(serializer(), file.readText()).also { it.validate() }
    }
}

class AppStateStore private constructor(private val file: File) {
    companion object {
        @Volatile
        private var instance: AppStateStore? = null

        fun get(paths: AppStoragePaths): AppStateStore = instance ?: synchronized(this) { instance ?: AppStateStore(paths.state).also { instance = it } }
    }

    var value: AppState = runCatching { AppState.load(file) }.getOrDefault(AppState())
        private set

    @Synchronized
    fun update(mutation: (AppState) -> AppState) {
        val stored = if (file.exists()) AppState.load(file) else AppState()
        if (stored != value) throw IllegalStateException("app state changed externally")
        val next = mutation(value)
        if (next == value) return
        next.save(file)
        value = next
    }
}

internal val storageJson = Json {
    prettyPrint = true
    ignoreUnknownKeys = true
    encodeDefaults = true
    explicitNulls = false
}

internal fun File.writeAtomically(text: String) {
    parentFile?.mkdirs()
    val staged = File(parentFile, "$name.tmp")
    staged.writeText(text + "\n")
    if (!staged.renameTo(this)) throw IllegalStateException("Could not save $name")
}

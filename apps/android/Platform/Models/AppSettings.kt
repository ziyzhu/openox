package ai.openox.ox.platform.models

import java.io.File
import kotlinx.serialization.Serializable

@Serializable
data class AppSettings(val format: Int = 1, val language: String = "system") {
    fun validate() {
        if (format != 1 || language !in setOf("system", "en", "zh-Hans")) throw IllegalStateException("Stored app settings data is not compatible with this version of Ox.")
    }

    fun save(file: File) {
        validate()
        file.writeAtomically(storageJson.encodeToString(serializer(), this))
    }

    companion object {
        fun load(file: File): AppSettings = storageJson.decodeFromString(serializer(), file.readText()).also { it.validate() }
    }
}

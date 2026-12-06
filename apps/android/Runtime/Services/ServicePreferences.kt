package ai.openox.ox.runtime.services

import ai.openox.ox.runtime.services.repository.Repository
import java.io.File
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json

/** Local display-name overrides in the Profile's .ox/services.json (format 1), as iOS ServicePreferences. */
@Serializable
data class ServicePreferences(val format: Int = 1, val names: Map<String, String> = emptyMap()) {
    fun validate() {
        if (format != 1 || names.keys.any { it.isEmpty() }) throw IllegalStateException("Service preferences are invalid")
    }

    fun save(file: File) {
        validate()
        Repository.atomicWrite(file, PRETTY.encodeToString(serializer(), this))
    }

    companion object {
        private val PRETTY = Json { prettyPrint = true; encodeDefaults = true }
        private val LENIENT = Json { ignoreUnknownKeys = true }

        fun load(file: File): ServicePreferences =
            if (!file.isFile) ServicePreferences() else LENIENT.decodeFromString(serializer(), file.readText()).also { it.validate() }
    }
}

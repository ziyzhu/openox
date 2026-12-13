package ai.openox.ox.runtime.profile

import ai.openox.ox.runtime.LocalHost
import ai.openox.ox.runtime.files.TextFile

class UserMemory(host: LocalHost) {
    private val file = TextFile(MEMORY_FILE, host) { "" }

    var text: String
        get() = file.text
        set(value) {
            file.text = value
        }

    val isLoaded: Boolean get() = file.isLoaded

    val errorMessage: String? get() = file.errorMessage

    fun reload() = file.reload()

    suspend fun waitUntilCurrent() = file.waitUntilCurrent()
}

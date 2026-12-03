package ai.openox.ox.runtime.profile

import ai.openox.ox.runtime.LocalHost
import ai.openox.ox.runtime.conversations.delete
import java.io.File
import java.nio.file.Files
import java.nio.file.StandardCopyOption
import java.util.UUID
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext

internal suspend fun LocalHost.readTextFile(name: String): String? = withContext(Dispatchers.IO) {
    profileFile(name).takeIf { it.isFile }?.readText()
}

internal suspend fun LocalHost.writeTextFile(text: String, name: String) = withContext(Dispatchers.IO) {
    val target = profileFile(name)
    target.parentFile?.mkdirs()
    val staged = File(target.parentFile, ".${target.name}.${UUID.randomUUID()}.tmp")
    try {
        staged.writeText(text)
        Files.move(staged.toPath(), target.toPath(), StandardCopyOption.REPLACE_EXISTING, StandardCopyOption.ATOMIC_MOVE)
    } finally {
        staged.delete()
    }
}

internal suspend fun LocalHost.memory(): String = readTextFile(MEMORY_FILE).orEmpty()

private fun LocalHost.profileFile(name: String) = File(profileRoot, "files/$name")

internal const val MEMORY_FILE = "MEMORY.md"

package ai.openox.ox.runtime.services.repository

import ai.openox.ox.runtime.files.FileLimits
import java.io.File
import java.nio.file.Files
import java.security.MessageDigest
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.addJsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonArray

suspend fun Repository.compareSources(service: String): JsonObject = withContext(Dispatchers.IO) {
    val sources = candidateSources[service]?.takeIf { it.size > 1 } ?: throw Repository.Failure("Service source conflict is no longer available; inspect conflicts again.")
    val fileSets = sources.map { source ->
        if (!File(source.root, "service.json").isFile) throw Repository.Failure("Service source directory is unavailable.")
        source.root.walkTopDown().onEnter(::requireRegularEntry).filter { requireRegularEntry(it) && it.isFile }
            .associate { file -> file.relativeTo(source.root).invariantSeparatorsPath to sourceFileHash(file) }
            .toSortedMap()
    }
    buildJsonObject {
        put("identical", fileSets.drop(1).all { it == fileSets.first() })
        putJsonArray("candidates") {
            sources.zip(fileSets).forEach { (source, files) ->
                addJsonObject {
                    put("repository", source.repositoryID)
                    putJsonArray("files") {
                        files.forEach { (path, value) ->
                            addJsonObject {
                                put("path", path)
                                put("bytes", value.first)
                                put("sha256", value.second)
                            }
                        }
                    }
                }
            }
        }
    }
}

private fun requireRegularEntry(file: File): Boolean {
    if (Files.isSymbolicLink(file.toPath())) throw Repository.Failure("Symbolic links are not supported")
    return true
}

private fun sourceFileHash(file: File): Pair<Int, String> {
    if (file.length() > FileLimits.TEXT_BYTES) throw Repository.Failure("Service file is too large.")
    val bytes = file.readBytes()
    return bytes.size to MessageDigest.getInstance("SHA-256").digest(bytes).joinToString("") { "%02x".format(it) }
}

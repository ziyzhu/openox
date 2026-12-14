package ai.openox.ox.runtime.rpc

import ai.openox.ox.android.remote.HostError
import ai.openox.ox.diagnostics.OxLog
import ai.openox.ox.platform.models.AppRegion
import ai.openox.ox.runtime.LocalHost
import ai.openox.ox.runtime.LocalHost.Companion.INVALID_PARAMS
import ai.openox.ox.runtime.bootstrapFilesResult
import ai.openox.ox.runtime.files.FileStore
import ai.openox.ox.runtime.files.availablePath
import java.util.Base64
import kotlinx.serialization.KSerializer
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.put

internal fun LocalHost.handleSetRegion(params: JsonObject): JsonElement {
    val command = decode(ProfileProtocol.SetRegionRequest.serializer(), params)
    if (command.region !in AppRegion.REGIONS) throw HostError.Rpc(INVALID_PARAMS, "invalid region: ${command.region}")
    AppRegion.get(application).setForTesting(command.region)
    return JsonObject(emptyMap())
}

internal fun LocalHost.handleSetKey(params: JsonObject): JsonElement {
    val command = decode(ProfileProtocol.SetKeyRequest.serializer(), params)
    if (command.providerId.isEmpty()) throw HostError.Rpc(INVALID_PARAMS, "missing providerId")
    providers.entry(command.providerId) ?: throw HostError.Rpc(INVALID_PARAMS, "unknown provider: ${command.providerId}")
    val key = command.key.orEmpty()
    providers.setKey(command.providerId, key)
    OxLog.info("ProfileRPC.debug.providers.setKey", "provider" to command.providerId, "chars" to key.length)
    return JsonObject(emptyMap())
}

internal suspend fun LocalHost.handleBootstrapFiles(params: JsonObject): JsonElement {
    val command = decode(ProfileProtocol.BootstrapFilesRequest.serializer(), params)
    if (command.artifacts.isEmpty()) throw HostError.Rpc(INVALID_PARAMS, "no artifacts")
    val installed = mutableListOf<String>()
    val created = mutableListOf<String>()
    try {
        for (file in command.artifacts) {
            val bytes = bytes(file.data)
            val duplicate = artifactPaths().firstOrNull { path ->
                bootstrapFileFamily(path.substringAfterLast('/')) == bootstrapFileFamily(FileStore.sanitizedFilename(file.name.substringAfterLast('/'))) && read(path)?.contentEquals(bytes) == true
            }
            if (duplicate != null) {
                installed += duplicate.substringAfterLast('/')
                continue
            }
            val path = availablePath(ARTIFACTS, file.name)
            write(path, bytes)
            created += path
            installed += path.substringAfterLast('/')
        }
    } catch (error: Exception) {
        created.asReversed().forEach { path -> runCatching { runtime.command(buildJsonObject { put("action", "fileRemove"); put("path", path) }) } }
        OxLog.error("ProfileRPC.debug.artifacts.bootstrap", error, "imported" to created.size)
        throw error
    }
    OxLog.info("ProfileRPC.debug.artifacts.bootstrap", "count" to installed.size, "files" to installed.joinToString(","))
    return ProfileProtocol.bootstrapFilesResult(installed)
}

internal suspend fun LocalHost.handleWriteFile(params: JsonObject): JsonElement {
    val command = decode(ProfileProtocol.WriteFileRequest.serializer(), params)
    val bytes = bytes(command.data)
    val path = "$ARTIFACTS/${FileStore.sanitizedFilename(command.name.substringAfterLast('/'))}"
    write(path, bytes)
    OxLog.info("ProfileRPC.debug.artifacts.write", "file" to path.substringAfterLast('/'), "bytes" to bytes.size)
    return JsonObject(emptyMap())
}

internal fun bootstrapFileFamily(fileName: String): String {
    val extension = fileName.substringAfterLast('.', "")
    var stem = if (extension.isEmpty()) fileName else fileName.substringBeforeLast('.')
    val space = stem.lastIndexOf(' ')
    if (space >= 0 && stem.substring(space + 1).toIntOrNull() != null) stem = stem.substring(0, space)
    return "${stem.lowercase()}.${extension.lowercase()}"
}

private suspend fun LocalHost.artifactPaths(): List<String> =
    ((runtime.command(buildJsonObject {
        put("action", "fileList")
        put("prefix", ARTIFACTS)
    }) as? JsonObject)?.get("files") as? JsonArray).orEmpty().mapNotNull { ((it as? JsonObject)?.get("path") as? JsonPrimitive)?.contentOrNull }

private suspend fun LocalHost.read(path: String): ByteArray? = runCatching {
    val read = runtime.command(buildJsonObject {
        put("action", "fileRead")
        put("path", path)
    }) as? JsonObject
    (read?.get("base64") as? JsonPrimitive)?.contentOrNull?.let(Base64.getDecoder()::decode) ?: (read?.get("content") as? JsonPrimitive)?.contentOrNull?.toByteArray()
}.getOrNull()

private suspend fun LocalHost.write(path: String, bytes: ByteArray) {
    runtime.command(buildJsonObject {
        put("action", "fileWriteBinary")
        put("path", path)
        put("base64", Base64.getEncoder().encodeToString(bytes))
    })
}

private fun bytes(base64: String): ByteArray =
    runCatching { Base64.getDecoder().decode(base64) }.getOrElse { throw HostError.Rpc(INVALID_PARAMS, "invalid data") }

private fun <T> decode(serializer: KSerializer<T>, params: JsonObject): T =
    runCatching { requests.decodeFromJsonElement(serializer, params) }.getOrElse { throw HostError.Rpc(INVALID_PARAMS, "Invalid params") }

private val requests = Json { ignoreUnknownKeys = true }
private const val ARTIFACTS = "artifacts"

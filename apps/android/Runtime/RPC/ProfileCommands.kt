package ai.openox.ox.runtime.rpc

import ai.openox.ox.android.remote.HostError
import ai.openox.ox.diagnostics.OxLog
import ai.openox.ox.runtime.LocalHost
import ai.openox.ox.runtime.LocalHost.Companion.INVALID_PARAMS
import ai.openox.ox.runtime.profile.MEMORY_FILE
import ai.openox.ox.runtime.profile.Profile
import ai.openox.ox.runtime.profile.ProfileIO
import ai.openox.ox.runtime.profile.memory
import ai.openox.ox.runtime.profile.writeTextFile
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonObject

internal fun LocalHost.profileRow(profile: Profile) = buildJsonObject {
    put("id", profile.id)
    put("name", profile.name)
    put("location", profile.location.label)
    put("version", profile.version)
    put("active", true)
}

internal suspend fun LocalHost.profileResult(profile: Profile, contents: Boolean): JsonElement = buildJsonObject {
    put("profile", profileRow(profile))
    if (contents) {
        put("memory", memory())
        put("soul", "")
    }
}

internal suspend fun LocalHost.handleInspectProfile(): JsonElement {
    OxLog.info("profile.inspect")
    return profileResult(profile(), contents = true)
}

internal suspend fun LocalHost.handleUpdateProfile(params: JsonObject): JsonElement {
    fun text(key: String) = (params[key] as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull
    if (sessions.values.any { it.running }) throw HostError.Rpc(INVALID_PARAMS, "Stop running conversations before updating the Profile")
    if (text("soul") != null) throw HostError.Rpc(INVALID_PARAMS, "Voice preferences now live in MEMORY.md. Update memory instead.")
    val name = text("name")
    val memory = text("memory")
    if (name == null && memory == null) throw HostError.Rpc(INVALID_PARAMS, "No Profile updates supplied")
    if (name != null && (name.isBlank() || name.length > 100)) throw HostError.Rpc(INVALID_PARAMS, "Invalid or duplicate Profile name")
    if (memory != null && memory.length > MAX_MEMORY) throw HostError.Rpc(INVALID_PARAMS, "Memory exceeds the size limit")
    var profile = profile()
    if (name != null) {
        val clean = ProfileIO.cleanName(name)
        if (clean != profile.name && ProfileIO.profiles(paths).any { it.name == clean }) {
            throw HostError.Rpc(INVALID_PARAMS, "A Profile named “$clean” already exists. Choose a different name.")
        }
        paths.pendingRenames.mkdirs()
        java.io.File(paths.pendingRenames, profile.id).writeText(clean)
        profile = profile.copy(name = clean)
    }
    if (memory != null) writeTextFile(memory, MEMORY_FILE)
    OxLog.info("profile.update", "renamed" to (name != null), "memoryChars" to memory?.length)
    return profileResult(profile, contents = true)
}

private const val MAX_MEMORY = 524_288

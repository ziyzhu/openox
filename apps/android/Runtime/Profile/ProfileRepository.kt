package ai.openox.ox.runtime.profile

import ai.openox.ox.runtime.LocalHost
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.put

internal suspend fun LocalHost.readTextFile(name: String): String? {
    val listed = runtime.command(buildJsonObject {
        put("action", "fileList")
        put("prefix", name)
    }) as? JsonObject
    val files = (listed?.get("files") as? JsonArray).orEmpty()
    if (files.none { ((it as? JsonObject)?.get("path") as? JsonPrimitive)?.contentOrNull == name }) return null
    val result = runtime.command(buildJsonObject {
        put("action", "fileRead")
        put("path", name)
    }) as? JsonObject
    return (result?.get("content") as? JsonPrimitive)?.contentOrNull ?: throw IllegalStateException("Profile document is not text")
}

internal suspend fun LocalHost.writeTextFile(text: String, name: String) {
    runtime.command(buildJsonObject {
        put("action", "fileWrite")
        put("path", name)
        put("text", text)
    })
}

internal suspend fun LocalHost.memory(): String = readTextFile(MEMORY_FILE).orEmpty()

internal const val MEMORY_FILE = "MEMORY.md"

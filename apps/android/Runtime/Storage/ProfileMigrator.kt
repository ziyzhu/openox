package ai.openox.ox.runtime.storage

import ai.openox.ox.diagnostics.OxLog
import ai.openox.ox.runtime.durable.AgentDatabase
import ai.openox.ox.runtime.durable.AgentRuntime
import ai.openox.ox.runtime.durable.AgentRuntimeException
import ai.openox.ox.runtime.durable.DurableFileStore
import ai.openox.ox.runtime.profile.Profile
import java.io.File
import java.util.UUID
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonArray
import kotlinx.serialization.json.putJsonObject

object ProfileMigrator {
    suspend fun createFreshProfile(profile: Profile, paths: AppStoragePaths, harness: () -> String) {
        val stage = File(paths.applicationSupport, "StorageMigration/PiProfiles/${profile.id}/fresh-${UUID.randomUUID()}")
        if (!stage.mkdirs()) throw IllegalStateException("Could not stage the Profile")
        try {
            staged(stage, stage, paths, harness, "Fresh Profile installation") { runtime ->
                runtime.command(buildJsonObject {
                    put("action", "installProfile")
                    putJsonObject("draft") {
                        put("format", 1)
                        put("profileID", profile.id)
                        putJsonArray("documents") {}
                        putJsonArray("artifacts") {}
                        putJsonArray("conversations") {}
                    }
                })
            }
            staged(stage, stage, paths, harness, "Profile file preparation") { runtime ->
                runtime.command(open(profile.id) { put("fileBacked", true) })
                runtime.command(buildJsonObject { put("action", "filesPrepare") })
            }
            val state = File(stage, AppStoragePaths.PROFILE_STATE).apply { mkdirs() }
            listOf("state.sqlite", "state.sqlite-wal", "state.sqlite-shm").map { File(stage, it) }.filter { it.isFile }.forEach { move(it, File(state, it.name)) }
            listOf(".files", "staging").forEach { File(stage, it).deleteRecursively() }
            staged(stage, state, paths, harness, "Public files preparation") { runtime ->
                runtime.command(open(profile.id) {
                    put("physicalFiles", true)
                    put("fileBacked", true)
                })
                runtime.command(buildJsonObject {
                    put("action", "publicFilesPrepare")
                    put("splitStorage", true)
                })
            }
            File(stage, "staging").deleteRecursively()
            merge(stage, profile.root)
            OxLog.info("storage.fresh.published", "profile" to profile.id)
        } catch (error: Exception) {
            OxLog.error("storage.fresh.failed", "profile" to profile.id, "message" to error.message)
            throw error
        } finally {
            stage.parentFile?.deleteRecursively()
        }
    }

    private fun open(profileId: String, options: kotlinx.serialization.json.JsonObjectBuilder.() -> Unit): JsonObject = buildJsonObject {
        put("action", "open")
        put("profileID", profileId)
        put("prepareFiles", true)
        options()
    }

    private suspend fun staged(content: File, state: File, paths: AppStoragePaths, harness: () -> String, purpose: String, body: suspend (AgentRuntime) -> Unit) {
        val files = DurableFileStore(content, state, paths.trash)
        val runtime = AgentRuntime(harness, AgentDatabase(File(state, "state.sqlite"))) { method, params, _ ->
            if (method == "files") files.perform(params) else throw AgentRuntimeException("$purpose forbids native capabilities: $method")
        }
        try {
            body(runtime)
            if (purpose != "Fresh Profile installation") runtime.command(buildJsonObject { put("action", "close") })
        } finally {
            runtime.close()
            files.close()
        }
    }

    private fun merge(source: File, destination: File) {
        source.listFiles().orEmpty().sortedBy { it.name == AppStoragePaths.PROFILE_STATE }.forEach { child ->
            val target = File(destination, child.name)
            if (child.isDirectory && target.isDirectory) merge(child, target)
            else if (!target.exists()) move(child, target)
        }
    }

    private fun move(from: File, to: File) {
        to.parentFile?.mkdirs()
        if (!from.renameTo(to)) throw IllegalStateException("Could not move ${from.name}")
    }
}

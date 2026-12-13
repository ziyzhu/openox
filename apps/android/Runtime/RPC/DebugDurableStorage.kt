package ai.openox.ox.runtime.rpc

import ai.openox.ox.android.remote.HostError
import ai.openox.ox.diagnostics.OxLog
import ai.openox.ox.runtime.LocalHost
import ai.openox.ox.runtime.LocalHost.Companion.INVALID_PARAMS
import ai.openox.ox.runtime.durable.AgentDatabase
import ai.openox.ox.runtime.durable.AgentRuntime
import ai.openox.ox.runtime.durable.AgentRuntimeException
import java.io.File
import java.util.concurrent.atomic.AtomicBoolean
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonObject

@Serializable
data class DurableStorageRequest(
    val caseID: String,
    val action: String,
    val testCase: Int? = null,
    val mode: String? = null,
    val scale: String? = null,
    val iterations: Int? = null,
    val benchmark: Int? = null,
)

internal suspend fun LocalHost.handleDurableStorage(params: JsonObject): JsonElement {
    val request = runCatching { json.decodeFromJsonElement(DurableStorageRequest.serializer(), params) }
        .getOrElse { throw HostError.Rpc(INVALID_PARAMS, "Invalid params") }
    return DurableStorageController.command(request, application.cacheDir) { asset("harness-storage.js") }
}

private object DurableStorageController {
    private val running = AtomicBoolean(false)

    suspend fun command(request: DurableStorageRequest, caches: File, bundle: () -> String): JsonElement {
        if (request.action !in ACTIONS) throw AgentRuntimeException("Unknown upstream storage diagnostic")
        val directory = File(caches, "PiDurableDiagnostics/${request.action}/${request.caseID}")
        if (directory.exists()) throw AgentRuntimeException("Storage diagnostic requires a fresh fixture")
        if (!running.compareAndSet(false, true)) throw AgentRuntimeException("Storage diagnostic is running")
        val runtime = AgentRuntime(bundle, AgentDatabase(File(directory.apply { mkdirs() }, "session.sqlite"))) { method, _, _ ->
            throw AgentRuntimeException("Unavailable native capability $method")
        }
        try {
            val result = runtime.command(json.encodeToJsonElement(DurableStorageRequest.serializer(), request).jsonObject, request.action)
            OxLog.info("PiDurable.storage.completed", "action" to request.action, "case" to request.caseID)
            return result
        } finally {
            runtime.close()
            if (!directory.deleteRecursively()) OxLog.warning("PiDurable.storage.cleanup.failed", "case" to request.caseID)
            running.set(false)
        }
    }

    private val ACTIONS = setOf("storageConformance", "storageBenchmark")
}

private val json = Json { ignoreUnknownKeys = true; explicitNulls = false }

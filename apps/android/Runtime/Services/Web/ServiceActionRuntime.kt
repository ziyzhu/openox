package ai.openox.ox.runtime.services.web

import kotlinx.serialization.json.JsonPrimitive

/** The shared ServiceActionRuntime.js plus a runtime created for one service domain, as iOS ServiceActionRuntime. */
object ServiceActionRuntime {
    @Volatile private var runtime: String? = null

    fun install(source: String) {
        runtime = source
    }

    fun source(domain: String): String = "${runtime ?: error("Missing ServiceActionRuntime.js")}\nwindow.ox = window.__openOxCreateServiceRuntime(${JsonPrimitive(domain)});"

    /** The library alone, for callers that build a scoped runtime per service revision. */
    val library: String get() = runtime ?: error("Missing ServiceActionRuntime.js")
}

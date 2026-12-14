package ai.openox.ox.runtime.services

import ai.openox.ox.diagnostics.OxLog
import ai.openox.ox.runtime.services.web.BrowserSessionStore
import ai.openox.ox.runtime.services.web.FrameTarget
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive

val JsonElement.logShape: String
    get() = when (this) {
        is JsonNull -> "null"
        is JsonArray -> "array[$size]"
        is JsonObject -> "object{$size}"
        is JsonPrimitive -> "scalar"
    }

suspend fun ServiceTools.debugEvaluate(conversation: Int, domain: String, script: String): JsonElement {
    val service = services.resolve(domain)
    val frame = debugFrame(conversation, service, null)
    OxLog.info("Service.debugEvaluate", "domain" to service.domain, "bytes" to script.length)
    return try {
        pages.evaluate(conversation, frame.id, script).also { OxLog.info("Service.debugEvaluate.result", "domain" to service.domain, "value" to it.logShape) }
    } catch (error: Exception) {
        OxLog.error("Service.debugEvaluate.error", error, "domain" to service.domain)
        throw error
    }
}

internal suspend fun ServiceTools.debugFrame(conversation: Int, service: ServiceDefinition, baseUrl: String?): FrameTarget {
    val existing = debugPages[service.domain]?.let { pageId ->
        runCatching { pages.frames(conversation, pageId).firstOrNull { service.owns(it.host) } }.getOrNull()
    }
    if (existing != null && baseUrl == null) return existing
    val url = baseUrl ?: service.manifest.string("baseUrl") ?: "https://${service.domain}/"
    val opened = pages.open(conversation, url, purpose = BrowserSessionStore.Purpose.Debug)
    debugPages.put(service.domain, (opened.getValue("pageId") as JsonPrimitive).content)?.let { previous -> runCatching { pages.close(conversation, previous) } }
    return pages.frame(conversation, (opened.getValue("mainFrameId") as JsonPrimitive).content)
}

fun ServiceTools.forgetDebugPages() = debugPages.clear()

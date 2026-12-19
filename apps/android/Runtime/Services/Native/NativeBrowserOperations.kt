package ai.openox.ox.runtime.services.native

import ai.openox.ox.diagnostics.OxLog
import ai.openox.ox.runtime.services.ServiceTools
import ai.openox.ox.runtime.services.ServiceTools.Companion.DEFAULT_WAIT_MS
import ai.openox.ox.runtime.services.ServiceTools.Companion.INIT_DOMAIN
import ai.openox.ox.runtime.services.ServiceTools.Companion.MAX_WAIT_MS
import ai.openox.ox.runtime.services.authorize
import ai.openox.ox.runtime.services.string
import ai.openox.ox.runtime.services.web.BrowserEventLog
import ai.openox.ox.runtime.services.web.addInitScript
import ai.openox.ox.runtime.services.web.events
import ai.openox.ox.runtime.services.web.navigate
import ai.openox.ox.runtime.services.web.pdf
import ai.openox.ox.runtime.services.web.reload
import ai.openox.ox.runtime.services.web.screenshot
import ai.openox.ox.runtime.services.web.travel
import ai.openox.ox.runtime.services.web.waitForEvent
import ai.openox.ox.runtime.services.web.waitForURL
import ai.openox.ox.runtime.services.web.authorizePage
import ai.openox.ox.runtime.services.web.eventName
import ai.openox.ox.runtime.services.web.readEventBody
import ai.openox.ox.runtime.vm.ExecutionBudget
import ai.openox.ox.runtime.vm.OxFunctionError
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.longOrNull
import kotlinx.serialization.json.put

internal suspend fun ServiceTools.invokeBrowserOperation(conversation: Int, actionID: String, arguments: JsonObject, budget: ExecutionBudget): JsonElement? {
    if (actionID !in setOf("newPage", "pages", "close")) (arguments.string("pageId") ?: arguments.string("frameId"))?.let { pages.wake(conversation, it) }
    return browserOperation(conversation, actionID, arguments, budget)
}

private suspend fun ServiceTools.browserOperation(conversation: Int, actionID: String, arguments: JsonObject, budget: ExecutionBudget): JsonElement? = when (actionID) {
    "newPage" -> openBrowserPage(
        conversation, arguments.required("url"),
        if (arguments.string("networkContent") == "embed") BrowserEventLog.NetworkContent.Embed else BrowserEventLog.NetworkContent.Omit,
    )
    "pages" -> listBrowserPages(conversation)
    "frames" -> listBrowserFrames(conversation, arguments.required("pageId"))
    "close" -> buildJsonObject { put("closed", pages.close(conversation, arguments.required("pageId"))) }
    "events" -> {
        val pageId = arguments.required("pageId")
        authorizePage(conversation, pageId, budget)
        val limit = (arguments["limit"] as? JsonPrimitive)?.intOrNull?.coerceIn(1, 500) ?: 200
        pages.events(conversation, pageId, arguments.string("after"), arguments.string("event")?.let { setOf(eventName(it)) }, limit)
    }
    "waitForEvent" -> {
        val pageId = arguments.required("pageId")
        authorizePage(conversation, pageId, budget)
        val timeout = ((arguments["timeoutMs"] as? JsonPrimitive)?.longOrNull ?: DEFAULT_WAIT_MS).coerceIn(100, MAX_WAIT_MS)
        budget.exempt { pages.waitForEvent(conversation, pageId, setOf(eventName(arguments.required("event"))), timeout) }
    }
    "readEventBody" -> readEventBody(conversation, arguments, budget)
    "addInitScript" -> {
        val pageId = arguments.required("pageId")
        val source = arguments.required("script")
        val domains = (arguments["domains"] as? JsonArray).orEmpty().mapNotNull { (it as? JsonPrimitive)?.contentOrNull?.trim()?.lowercase()?.takeIf(String::isNotEmpty) }.distinct().sorted()
        if (domains.isEmpty() || domains.size > 50 || source.length > 100_000 || domains.any { !INIT_DOMAIN.matches(it) }) {
            throw OxFunctionError("invalid_arguments", "invalid or excessive document-start script")
        }
        domains.map(ai.openox.ox.runtime.services.web.ServiceWebsiteDataCoordinator::site).toSet().sorted().forEach { authorize(conversation, it, budget) }
        pages.addInitScript(conversation, pageId, source, domains)
    }
    "screenshot" -> {
        val pageId = arguments.required("pageId")
        val approval = authorizePage(conversation, pageId, budget)
        val (url, bitmap) = pages.screenshot(conversation, pageId, approval)
        val prepared = ai.openox.ox.runtime.files.ImagePreparer.prepare(bitmap)
        val file = exportFile(conversation, arguments.string("filename")?.let { name -> if (name.contains('.')) name else "$name.${prepared.fileExtension}" }, prepared.mimeType, prepared.data)
        OxLog.info("browser.screenshot", "page" to pageId, "bytes" to prepared.data.size)
        buildJsonObject {
            put("url", url)
            put("contentType", prepared.mimeType)
            put("width", prepared.width)
            put("height", prepared.height)
            put("bytes", prepared.data.size)
            put("attached", true)
            put("file", file)
        }
    }
    "pdf" -> {
        val pageId = arguments.required("pageId")
        val approval = authorizePage(conversation, pageId, budget)
        val target = java.io.File(scratch(conversation), "export-${java.util.UUID.randomUUID()}.pdf")
        try {
            val (url, count) = budget.exempt { pages.pdf(conversation, pageId, target, approval) }
            val bytes = target.readBytes()
            val file = exportFile(conversation, arguments.string("filename")?.let { if (it.endsWith(".pdf", true)) it else "$it.pdf" }, "application/pdf", bytes)
            OxLog.info("browser.pdf", "page" to pageId, "pages" to count, "bytes" to bytes.size)
            buildJsonObject {
                put("url", url)
                put("contentType", "application/pdf")
                put("pages", count)
                put("bytes", bytes.size)
                put("attached", true)
                put("file", file)
            }
        } finally {
            target.delete()
        }
    }
    "goto" -> pages.navigate(conversation, arguments.required("pageId"), arguments.required("url"))
    "reload" -> pages.reload(conversation, arguments.required("pageId"), (arguments["fromOrigin"] as? JsonPrimitive)?.booleanOrNull == true)
    "goBack" -> pages.travel(conversation, arguments.required("pageId"), forward = false)
    "goForward" -> pages.travel(conversation, arguments.required("pageId"), forward = true)
    "waitForURL" -> pages.waitForURL(
        conversation, arguments.required("pageId"), arguments.string("url"),
        ((arguments["timeoutMs"] as? JsonPrimitive)?.longOrNull ?: DEFAULT_WAIT_MS).coerceIn(100, MAX_WAIT_MS),
    )
    "evaluate" -> {
        val frame = pages.frame(conversation, arguments.required("frameId"))
        authorize(conversation, frame.host, budget)
        pages.evaluate(conversation, frame.id, arguments.required("script"))
    }
    else -> null
}

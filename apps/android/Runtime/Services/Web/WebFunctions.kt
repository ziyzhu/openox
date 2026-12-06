package ai.openox.ox.runtime.services.web

import ai.openox.ox.diagnostics.OxLog
import ai.openox.ox.runtime.services.ServiceTools
import ai.openox.ox.runtime.services.ServiceTools.Companion.DEFAULT_WAIT_MS
import ai.openox.ox.runtime.services.ServiceTools.Companion.INIT_DOMAIN
import ai.openox.ox.runtime.services.ServiceTools.Companion.MAX_WAIT_MS
import ai.openox.ox.runtime.services.ServiceTools.Companion.PAGE_LIMIT
import ai.openox.ox.runtime.services.string
import ai.openox.ox.runtime.vm.ExecutionBudget
import ai.openox.ox.runtime.vm.OxFunctionError
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.add
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.longOrNull
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonArray
import kotlinx.serialization.json.putJsonObject

/** The ox.web.browser functions, as iOS Conversation.browserOperation. */
internal suspend fun ServiceTools.browserCall(conversation: Int, name: String, arguments: JsonObject, budget: ExecutionBudget): JsonElement? = when (name) {
    "ox.web.browser.newPage" -> pages.open(
        conversation, arguments.required("url"),
        if (arguments.string("networkContent") == "embed") BrowserEventLog.NetworkContent.Embed else BrowserEventLog.NetworkContent.Omit,
    )
    "ox.web.browser.events" -> {
        val pageId = arguments.required("pageId")
        authorizePage(conversation, pageId, budget)
        val limit = (arguments["limit"] as? JsonPrimitive)?.intOrNull?.coerceIn(1, 500) ?: 200
        pages.events(conversation, pageId, arguments.string("after"), arguments.string("event")?.let { setOf(eventName(it)) }, limit)
    }
    "ox.web.browser.waitForEvent" -> {
        val pageId = arguments.required("pageId")
        authorizePage(conversation, pageId, budget)
        val timeout = ((arguments["timeoutMs"] as? JsonPrimitive)?.longOrNull ?: DEFAULT_WAIT_MS).coerceIn(100, MAX_WAIT_MS)
        budget.exempt { pages.waitForEvent(conversation, pageId, setOf(eventName(arguments.required("event"))), timeout) }
    }
    "ox.web.browser.readEventBody" -> readEventBody(conversation, arguments, budget)
    "ox.web.browser.addInitScript" -> {
        val pageId = arguments.required("pageId")
        val source = arguments.required("script")
        val domains = (arguments["domains"] as? JsonArray).orEmpty().mapNotNull { (it as? JsonPrimitive)?.contentOrNull?.trim()?.lowercase()?.takeIf(String::isNotEmpty) }.distinct().sorted()
        if (domains.isEmpty() || domains.size > 50 || source.length > 100_000 || domains.any { !INIT_DOMAIN.matches(it) }) {
            throw OxFunctionError("invalid_arguments", "invalid or excessive document-start script")
        }
        domains.map(BrowserPages::site).toSet().sorted().forEach { authorize(conversation, it, budget) }
        pages.addInitScript(conversation, pageId, source, domains)
    }
    "ox.web.browser.screenshot" -> {
        val pageId = arguments.required("pageId")
        authorizePage(conversation, pageId, budget)
        val (url, bitmap) = pages.screenshot(conversation, pageId)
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
    "ox.web.browser.pdf" -> {
        val pageId = arguments.required("pageId")
        authorizePage(conversation, pageId, budget)
        val target = java.io.File(scratch(conversation), "export-${java.util.UUID.randomUUID()}.pdf")
        try {
            val (url, count) = budget.exempt { pages.pdf(conversation, pageId, target) }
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
    "ox.web.browser.goto" -> pages.navigate(conversation, arguments.required("pageId"), arguments.required("url"))
    "ox.web.browser.reload" -> pages.reload(conversation, arguments.required("pageId"))
    "ox.web.browser.goBack" -> pages.travel(conversation, arguments.required("pageId"), forward = false)
    "ox.web.browser.goForward" -> pages.travel(conversation, arguments.required("pageId"), forward = true)
    "ox.web.browser.waitForURL" -> pages.awaitUrl(
        conversation, arguments.required("pageId"), arguments.string("url"),
        ((arguments["timeoutMs"] as? JsonPrimitive)?.longOrNull ?: DEFAULT_WAIT_MS).coerceIn(100, MAX_WAIT_MS),
    )
    "ox.web.browser.frames" -> buildJsonObject {
        val attached = attached(conversation)
        val known = services.entries().mapNotNull { it.definition }
        putJsonArray("frames") { pages.frames(conversation, arguments.required("pageId")).forEach { add(described(it, known, attached)) } }
        put("framesTruncated", false)
    }
    "ox.web.browser.evaluate" -> {
        val frame = pages.frame(conversation, arguments.required("frameId"))
        authorize(conversation, frame.host, budget)
        pages.evaluate(conversation, frame.id, arguments.required("script"))
    }
    "ox.web.browser.snapshot" -> {
        val frame = pages.frame(conversation, arguments.required("frameId"))
        authorize(conversation, frame.host, budget)
        val attached = attached(conversation)
        val known = services.entries().mapNotNull { it.definition }
        JsonObject(pages.snapshot(conversation, frame.id, arguments.string("selector")) + mapOf(
            "frames" to buildJsonArray { add(described(frame, known, attached)) },
            "framesTruncated" to JsonPrimitive(false),
        ))
    }
    "ox.web.browser.showPage" -> buildJsonObject {
        put("status", if (budget.exempt { pages.present(conversation, arguments.required("pageId")) }) "completed" else "cancelled")
    }
    "ox.web.browser.close" -> buildJsonObject { put("closed", pages.close(conversation, arguments.required("pageId"))) }
    "ox.web.browser.pages" -> buildJsonObject {
        put("pages", pages.list(conversation))
        put("limit", PAGE_LIMIT)
    }
    else -> null
}

private suspend fun ServiceTools.authorizePage(conversation: Int, pageId: String, budget: ExecutionBudget) {
    pages.pageSite(conversation, pageId)?.let { authorize(conversation, it, budget) }
}

private fun eventName(name: String): String = name.takeIf { it in BrowserEventLog.NAMES } ?: throw OxFunctionError("invalid_arguments", "Unknown browser event $name")

/** Request and response bodies, raw or as a JSON shape, as iOS ServiceBrowserActionSession.readEventBody. */
private suspend fun ServiceTools.readEventBody(conversation: Int, arguments: JsonObject, budget: ExecutionBudget): JsonObject {
    val id = arguments.required("id")
    val record = pages.eventRecord(conversation, arguments.required("pageId"), id)
        ?.takeIf { (it["event"] as? JsonPrimitive)?.contentOrNull in setOf("request", "response") }
        ?: throw OxFunctionError("event_unavailable", "The event is unavailable or has no body. Read events again and use a retained request or response event id.")
    (record["site"] as? JsonPrimitive)?.contentOrNull?.let { authorize(conversation, it, budget) }
    if (arguments.string("mode") != "shape") return buildJsonObject {
        put("id", id)
        put("requestBody", record["requestBody"] ?: JsonNull)
        put("responseBody", record["responseBody"] ?: JsonNull)
    }
    return buildJsonObject {
        put("id", id)
        putJsonObject("bodyCoverage") {
            listOf("request", "response").forEach { side ->
                val text = (record["${side}Body"] as? JsonPrimitive)?.contentOrNull
                val parsed = text?.let { runCatching { kotlinx.serialization.json.Json.parseToJsonElement(it) }.getOrNull() }
                val truncated = booleanArrayOf(false)
                val budgetLeft = intArrayOf(128)
                this@buildJsonObject.put("${side}Shape", parsed?.let { bodyShape(it, 0, budgetLeft, truncated) } ?: JsonNull)
                putJsonObject(side) {
                    put("status", if (text == null) "unavailable" else if (parsed == null) "invalid_json" else "json")
                    put("shapeTruncated", truncated[0])
                    put("bodyCompleteness", "unknown")
                }
            }
        }
    }
}

private fun bodyShape(value: JsonElement, depth: Int, budget: IntArray, truncated: BooleanArray): JsonObject {
    if (budget[0] <= 0 || depth >= 5) {
        truncated[0] = true
        return buildJsonObject { put("type", "uninspected") }
    }
    budget[0] -= 1
    return when {
        value is JsonObject -> buildJsonObject {
            put("type", "object")
            putJsonObject("properties") {
                for (key in value.keys.sorted()) {
                    if (budget[0] <= 0) { truncated[0] = true; break }
                    if (key.length > 256) { truncated[0] = true; continue }
                    put(key, bodyShape(value.getValue(key), depth + 1, budget, truncated))
                }
            }
        }
        value is JsonArray -> buildJsonObject {
            put("type", "array")
            if (value.size > 5) truncated[0] = true
            val items = mutableListOf<JsonObject>()
            for (item in value.take(5)) {
                if (budget[0] <= 0) { truncated[0] = true; break }
                bodyShape(item, depth + 1, budget, truncated).let { if (it !in items) items += it }
            }
            put("items", JsonArray(items))
        }
        value is JsonNull -> buildJsonObject { put("type", "null") }
        value is JsonPrimitive && value.isString -> buildJsonObject { put("type", "string") }
        value is JsonPrimitive && value.booleanOrNull != null -> buildJsonObject { put("type", "boolean") }
        else -> buildJsonObject { put("type", "number") }
    }
}

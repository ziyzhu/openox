package ai.openox.ox.runtime.services.web

import ai.openox.ox.runtime.services.ServiceTools
import ai.openox.ox.runtime.services.authorize
import ai.openox.ox.runtime.services.described
import ai.openox.ox.runtime.services.native.invokeBrowserOperation
import ai.openox.ox.runtime.services.native.listBrowserFrames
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
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonObject

/** The ox.web.browser functions, as iOS Conversation.browserOperation. */
internal suspend fun ServiceTools.browserCall(conversation: Int, name: String, arguments: JsonObject, budget: ExecutionBudget): JsonElement? = when (name) {
    "ox.web.browser.frames" -> listBrowserFrames(conversation, arguments.required("pageId"))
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
    else -> invokeBrowserOperation(conversation, name.removePrefix("ox.web.browser."), arguments, budget)
}

internal suspend fun ServiceTools.authorizePage(conversation: Int, pageId: String, budget: ExecutionBudget) {
    pages.pageSite(conversation, pageId)?.let { authorize(conversation, it, budget) }
}

internal fun eventName(name: String): String = name.takeIf { it in BrowserEventLog.NAMES } ?: throw OxFunctionError("invalid_arguments", "Unknown browser event $name")

/** Request and response bodies, raw or as a JSON shape, as iOS ServiceBrowserActionSession.readEventBody. */
internal suspend fun ServiceTools.readEventBody(conversation: Int, arguments: JsonObject, budget: ExecutionBudget): JsonObject {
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

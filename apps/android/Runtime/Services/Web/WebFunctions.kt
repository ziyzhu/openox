package ai.openox.ox.runtime.services.web

import ai.openox.ox.runtime.services.ServiceTools
import ai.openox.ox.runtime.services.authorize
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
            "frames" to frameMetadata(listOf(frame), known, attached),
            "framesTruncated" to JsonPrimitive(false),
        ))
    }
    "ox.web.browser.showPage" -> {
        pages.wake(conversation, arguments.required("pageId"))
        buildJsonObject { put("status", budget.exempt { pages.present(conversation, arguments.required("pageId")) }) }
    }
    else -> invokeBrowserOperation(conversation, name.removePrefix("ox.web.browser."), arguments, budget)
}

internal suspend fun ServiceTools.authorizePage(conversation: Int, pageId: String, budget: ExecutionBudget): BrowserApproval {
    pages.pageSite(conversation, pageId)?.let { authorize(conversation, it, budget) }
    return pages.approval(conversation, pageId)
}

internal fun eventName(name: String): String = name.takeIf { it in BrowserEventLog.NAMES } ?: throw OxFunctionError("invalid_arguments", "Unknown browser event $name")

/** Request and response bodies, raw or as a JSON shape, as iOS ServiceBrowserActionSession.readEventBody. */
internal suspend fun ServiceTools.readEventBody(conversation: Int, arguments: JsonObject, budget: ExecutionBudget): JsonObject {
    val id = arguments.required("id")
    val record = pages.eventRecord(conversation, arguments.required("pageId"), id)
        ?.takeIf { (it["event"] as? JsonPrimitive)?.contentOrNull in setOf("request", "response") }
        ?: throw OxFunctionError("event_unavailable", "The event is unavailable or has no body. Read events again and use a retained request or response event id.")
    (record["site"] as? JsonPrimitive)?.contentOrNull?.let { authorize(conversation, it, budget) }
    return readEventBody(record, id, arguments.string("mode"))
}


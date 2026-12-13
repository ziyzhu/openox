package ai.openox.ox.runtime.services.native

import ai.openox.ox.diagnostics.OxLog
import ai.openox.ox.runtime.services.ServiceTools
import ai.openox.ox.runtime.services.ServiceTools.Companion.PAGE_LIMIT
import ai.openox.ox.runtime.services.web.frameMetadata
import ai.openox.ox.runtime.services.web.BrowserEventLog
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonArray

internal suspend fun ServiceTools.openBrowserPage(conversation: Int, url: String, networkContent: BrowserEventLog.NetworkContent): JsonObject =
    pages.open(conversation, url, networkContent).also { opened ->
        OxLog.info("Browser.open", "owner" to conversation, "page" to (opened["pageId"] as? JsonPrimitive)?.content, "networkContent" to networkContent.name)
    }

internal suspend fun ServiceTools.listBrowserPages(conversation: Int): JsonObject {
    val list = pages.list(conversation)
    OxLog.info("Browser.pages", "owner" to conversation, "total" to list.size)
    return buildJsonObject {
        put("pages", list)
        put("limit", PAGE_LIMIT)
    }
}

internal suspend fun ServiceTools.listBrowserFrames(conversation: Int, pageID: String): JsonObject {
    val attached = attached(conversation)
    val known = catalog()
    return buildJsonObject {
        put("frames", ai.openox.ox.runtime.services.web.frameMetadata(pages.frames(conversation, pageID), known, attached))
        put("framesTruncated", false)
    }
}

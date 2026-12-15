package ai.openox.ox.runtime.services.web

import ai.openox.ox.diagnostics.OxLog
import ai.openox.ox.runtime.services.ServiceDefinition
import ai.openox.ox.runtime.vm.OxFunctionError
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.addJsonObject
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.put
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull

class FrameTarget(val id: String, val documentID: String, val origin: String, val parentID: String?, val isMainFrame: Boolean) {
    val host: String get() = origin.toHttpUrlOrNull()?.host.orEmpty()

    fun guarded(source: String): String =
        "if (window.__oxDocumentID !== ${JsonPrimitive(documentID)} || location.origin !== ${JsonPrimitive(origin)}) throw Error('Frame document changed; inspect the page again');\n$source"

    companion object {
        private const val MAIN_FRAME_SUFFIX = ":main"

        fun mainFrameID(pageID: String): String = pageID + MAIN_FRAME_SUFFIX

        fun pageID(frameID: String): String? = frameID.takeIf { it.endsWith(MAIN_FRAME_SUFFIX) }?.dropLast(MAIN_FRAME_SUFFIX.length)

        val frameIdentityScript = """
            (() => {
              if (!Object.hasOwn(window, '__oxDocumentID')) Object.defineProperty(window, '__oxDocumentID', { value: crypto.randomUUID() });
            })();
        """.trimIndent()
    }
}

internal suspend fun BrowserPages.discoverFrames(page: BrowserSession): List<FrameTarget> {
    val generation = page.navigationGeneration
    val source = """
        ${FrameTarget.frameIdentityScript}
        let parentID = null;
        try { if (window !== top) parentID = parent.__oxDocumentID || null; } catch {}
        return { id: window.__oxDocumentID, origin: location.origin, parentID };
    """.trimIndent()
    val fields = runCatching { evalOnce(page, source, DISCOVERY_MS) }.getOrNull() as? JsonObject
    if (!store.contains(page) || page.navigationGeneration != generation) throw EvalError.contextInvalidated()
    val id = (fields?.get("id") as? JsonPrimitive)?.contentOrNull
    val origin = (fields?.get("origin") as? JsonPrimitive)?.contentOrNull
    val found = when {
        id == null || origin == null -> emptyList()
        origin == "null" || !BrowserNavigation.allowsServiceNavigation(origin, page.userHost) -> {
            page.omittedFrames += 1
            emptyList()
        }
        else -> listOf(FrameTarget(FrameTarget.mainFrameID(page.id), id, origin, (fields["parentID"] as? JsonPrimitive)?.contentOrNull, isMainFrame = true))
    }
    page.frameTargets = found.associateBy { it.id }
    return found
}

internal suspend fun BrowserPages.requireFrame(page: BrowserSession, id: String): FrameTarget {
    if (!page.frameTargets.containsKey(id) && id != FrameTarget.mainFrameID(page.id)) throw frameUnavailable()
    return discoverFrames(page).firstOrNull { it.id == id } ?: throw frameUnavailable()
}

internal fun BrowserSession.observe(target: FrameTarget) {
    observedDocuments[target.id] = target.documentID
}

internal fun BrowserSession.requireObserved(target: FrameTarget) {
    if (observedDocuments[target.id] == target.documentID) return
    OxLog.warning("BrowserSession.unobserved", "session" to logLabel, "frame" to target.id, "main" to target.isMainFrame)
    throw OxFunctionError(
        "page_changed",
        "The page changed since it was last inspected. No action was executed. Inspect the page again with frames or snapshot, then decide whether to invoke the action. Do not automatically repeat an action whose outcome is uncertain.",
    )
}

fun frameMetadata(targets: List<FrameTarget>, services: List<ServiceDefinition>, attached: Set<String>): JsonArray = buildJsonArray {
    targets.forEach { target ->
        val service = services.filter { it.owns(target.host) }.maxByOrNull { it.domain.length }
        addJsonObject {
            put("id", target.id)
            put("parentId", target.parentID)
            put("origin", target.origin)
            put("isMainFrame", target.isMainFrame)
            put("serviceID", service?.let { "web:${it.domain}" })
            put("attached", service?.domain in attached)
        }
    }
}

private fun frameUnavailable() = OxFunctionError(
    "frame_unavailable",
    "The selected frame document is no longer available. No action was executed. List the page's frames again. Do not automatically repeat an action whose outcome is uncertain.",
)

private const val DISCOVERY_MS = 3_000L

internal suspend fun BrowserPages.requireObserved(owner: Int, target: FrameTarget) = withContext(Dispatchers.Main.immediate) {
    store.requireFramePage(target.id, owner).requireObserved(target)
}

internal suspend fun BrowserPages.markObserved(owner: Int, target: FrameTarget) = withContext(Dispatchers.Main.immediate) {
    val page = store.requireFramePage(target.id, owner)
    if (page.frameTargets[target.id]?.documentID == target.documentID) page.observe(target)
}

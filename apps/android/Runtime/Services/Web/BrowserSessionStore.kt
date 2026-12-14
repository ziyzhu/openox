package ai.openox.ox.runtime.services.web

import ai.openox.ox.diagnostics.OxLog
import ai.openox.ox.runtime.vm.OxFunctionError

class BrowserSessionStore {
    enum class Purpose(val logLabel: String) {
        Debug("debug"),
        Browser("browser"),
        Conversation("conversation"),
    }

    private val entries = LinkedHashMap<String, BrowserSession>()

    val sessions: List<BrowserSession> get() = entries.values.toList()

    fun requirePage(id: String, scopeID: Int): BrowserSession {
        val page = entries[id]?.takeIf { it.scopeID == scopeID && contains(it) } ?: throw OxFunctionError(
            "page_unavailable",
            "The selected page is closed or unavailable. List owned pages with pages and explicitly open a new page if needed. Do not replay uncertain writes.",
        )
        page.lastActiveAt = System.currentTimeMillis()
        return page
    }

    fun requireFramePage(id: String, scopeID: Int): BrowserSession {
        val matches = entries.values.filter { it.scopeID == scopeID && it.frameTargets.containsKey(id) }
        val page = matches.singleOrNull()?.takeIf(::contains) ?: throw OxFunctionError(
            "frame_unavailable",
            "The selected frame document is unavailable. List the page's frames and select a fresh frameId. Do not replay uncertain writes.",
        )
        page.lastActiveAt = System.currentTimeMillis()
        return page
    }

    fun contains(page: BrowserSession): Boolean = entries[page.id] === page && page.isOpen

    fun register(page: BrowserSession) {
        entries[page.id] = page
    }

    fun remove(page: BrowserSession): Boolean = entries.remove(page.id) != null

    fun reclaimable(isIdle: (BrowserSession) -> Boolean): BrowserSession? {
        val open = entries.values.filter { it.isOpen }
        if (open.size < MAXIMUM_AGENT_PAGES) return null
        return open.filter(isIdle).minWithOrNull(compareBy({ it.lastActiveAt }, { it.id })) ?: run {
            OxLog.warning("BrowserSession.open", "rejected" to "page_limit", "limit" to MAXIMUM_AGENT_PAGES)
            throw OxFunctionError(
                "page_limit_reached",
                "The active Profile already has eight agent pages in use. List pages and wait for an active operation or user interaction to finish. Opening a page reclaims the oldest idle page when at capacity.",
            )
        }
    }

    companion object {
        const val MAXIMUM_AGENT_PAGES = 8
    }
}

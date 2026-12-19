package ai.openox.ox.runtime.services.web

import ai.openox.ox.diagnostics.OxLog
import ai.openox.ox.runtime.vm.OxFunctionError

class BrowserSessionStore {
    enum class Purpose(val logLabel: String) {
        Debug("debug"),
        Browser("browser"),
        Conversation("conversation"),
    }

    class DormantPage(
        val id: String,
        val scopeID: Int,
        val url: String,
        val userHost: String?,
        val networkContent: BrowserEventLog.NetworkContent,
        val lastActiveAt: Long,
    )

    private val entries = LinkedHashMap<String, BrowserSession>()
    private val dormant = LinkedHashMap<String, DormantPage>()

    val dormantPages: List<DormantPage> get() = dormant.values.toList()

    fun dormantPage(id: String, scopeID: Int): DormantPage? = dormant[id]?.takeIf { it.scopeID == scopeID }

    fun forget(id: String) {
        dormant.remove(id)
    }

    fun forgetScope(scopeID: Int) {
        dormant.values.removeAll { it.scopeID == scopeID }
    }

    fun suspend(page: BrowserSession): Boolean {
        if (page.purpose != Purpose.Browser) return false
        val url = page.url ?: return false
        dormant[page.id] = DormantPage(page.id, page.scopeID, url, page.userHost, page.events.networkContent, page.lastActiveAt)
        dormant.values.filter { it.scopeID == page.scopeID }.sortedBy { it.lastActiveAt }
            .dropLast(MAXIMUM_DORMANT_PAGES).forEach { dormant.remove(it.id) }
        return true
    }

    fun expired(now: Long, isIdle: (BrowserSession) -> Boolean): List<BrowserSession> =
        entries.values.filter { it.isOpen && it.purpose == Purpose.Browser && isIdle(it) && now - it.lastActiveAt >= IDLE_LIFETIME_MS }

    fun nextExpiry(isIdle: (BrowserSession) -> Boolean): Long? {
        val open = entries.values.filter { it.isOpen && it.purpose == Purpose.Browser }
        if (open.isEmpty()) return null
        return (open.filter(isIdle).minOfOrNull { it.lastActiveAt } ?: System.currentTimeMillis()) + IDLE_LIFETIME_MS
    }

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
        FrameTarget.pageID(id)?.let { return requirePage(it, scopeID) }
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
        const val MAXIMUM_DORMANT_PAGES = 32
        const val IDLE_LIFETIME_MS = 120_000L
    }
}

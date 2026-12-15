package ai.openox.ox.runtime.services.web

object BrowserFunctionCatalog {
    class Action(val id: String, val label: String, val description: String, val hasModelGuidance: Boolean = false) {
        val name: String get() = "$PUBLIC_NAMESPACE.$id"
    }

    const val PUBLIC_NAMESPACE = "ox.web.browser"

    val actions: List<Action> = listOf(
        Action("newPage", "New Page", "Open an explicit conversation-owned page. At most eight agent pages may be open across the active Profile; opening pages count. At capacity, closes the least recently active idle page, including another conversation's page, and returns a fresh page with new IDs. Fails if every page is busy. Pages idle for two minutes become dormant: they keep their pageId and mainFrameId and reload their last URL on next use. mainFrameId stays valid across navigation. Reuse owned pages when useful and close them when no longer needed. The page records events from its first load; networkContent embed also records bounded, redacted request and response bodies."),
        Action("pages", "List Pages", "List every live agent page in the active Profile, including pages owned by other conversations, which count toward the eight-page limit, and this conversation's dormant pages, which do not count and reload their last URL on next use. Pages are sorted oldest lastActiveAt first; lastActiveAt is an ISO 8601 timestamp updated by page operations, not by listing. busy pages cannot be reclaimed. Opening at capacity reclaims the oldest idle page. Only owned pages expose full URLs and titles and accept page operations; other pages show their origin. Discover frame targets with frames."),
        Action("frames", "List Frames", "List fresh document targets of an explicit owned page, including the main document. The main frame keeps one frameId across navigation; a replaced subframe document invalidates its frameId. Frame discovery is bounded; cross-origin parents may be unknown. Approval-gated actions fail with page_changed when the target document changed since the last frames, snapshot, or action result."),
        Action("close", "Close Page", "Close an explicit idle conversation-owned page. Busy pages and pages awaiting user interaction cannot be closed. Does not clear website data or sign out."),
        Action("goto", "Go to URL", "Navigate Browser to an absolute public HTTPS URL. Simulator builds also allow loopback HTTP.", hasModelGuidance = true),
        Action("reload", "Reload", "Reload an explicit page, optionally revalidating every resource from its origin."),
        Action("goBack", "Go Back", "Navigate an explicit page to the previous item in its history. Returns navigated: false without a previous item."),
        Action("goForward", "Go Forward", "Navigate an explicit page to the next item in its history. Returns navigated: false without a next item."),
        Action("snapshot", "Snapshot", "Observe a bounded, read-only snapshot of the explicitly selected frame document without returning input values. Optionally scope with a CSS selector. Includes page identity, navigation generation, loading, security, frame discovery, and coverage limits; does not infer application readiness or authentication. Control id and name attributes are separate strings capped at 256 characters. Uses the same site authorization as evaluate. Discover fresh frame targets with frames; stale targets fail without fallback."),
        Action("waitForURL", "Wait for URL", "Wait until an explicit page finishes a navigation. With url, resolve once the finished page URL matches it, including immediately; * matches any characters. Without url, wait for the next finished navigation."),
        Action("showPage", "Show Page", "Present the exact live page with Done/Cancel after pausing event recording and clearing the init script. Await user interaction and return its status in the same execution. Completed acknowledges interaction, not task success.", hasModelGuidance = true),
        Action("evaluate", "Evaluate JavaScript", "Execute arbitrary JavaScript in Browser's page, including logged-in website data and network access.", hasModelGuidance = true),
        Action("pdf", "Export PDF", "Export an explicit complete page as a PDF attachment or named Profile file."),
        Action("screenshot", "Screenshot", "Capture an explicit page's rendered contents as an image attachment or named Profile file. Large pages are downsampled. Analyze a named file on device with ox.vision.analyze."),
        Action("addInitScript", "Add Init Script", "Replace an explicit page's document-start script for selected domains and reload it. Applies to future documents, not a single frame target. Calling again replaces the previous script; showPage and close remove it."),
        Action("events", "Read Events", "Read an explicit page's recorded events in order, like page.on() handlers run after the fact. Pass nextCursor as after for incremental reads; save a cursor before a step to read only what it caused. Reads do not consume events. The page keeps its latest 500 events; gap reports evicted unread events. Bodies are omitted; use readEventBody."),
        Action("waitForEvent", "Wait for Event", "Wait for an explicit page's next matching event, like page.waitForEvent(). Only events recorded after the call starts resolve it; read events for earlier ones."),
        Action("readEventBody", "Read Event Body", "Read the bounded, redacted bodies of one request or response event from a page opened with networkContent embed. mode defaults to raw; shape returns JSON field/type structure without scalar values. Body completeness is unknown; invalid_json can mean non-JSON or clipped content. Shape field names may still be private."),
    )

    fun action(named: String): Action? = actions.firstOrNull { it.name == named }
}

package ai.openox.ox.runtime.services.web

import ai.openox.ox.diagnostics.OxLog
import android.webkit.WebResourceRequest
import java.util.concurrent.ConcurrentHashMap

object SecretRequestGuard {
    private val installed = ConcurrentHashMap<String, String>()

    fun install(page: BrowserSession, owner: String) {
        val domain = owner.split(":", limit = 2).last().takeIf(String::isNotEmpty) ?: return
        if (installed.putIfAbsent(page.id, domain) != null) return
        OxLog.info("SecretRequestGuard.install", "page" to page.logLabel, "domain" to domain)
    }

    fun remove(page: BrowserSession) {
        installed.remove(page.id) ?: return
        OxLog.info("SecretRequestGuard.remove", "page" to page.logLabel)
    }

    fun blocks(page: BrowserSession, request: WebResourceRequest): Boolean {
        val domain = installed[page.id] ?: return false
        if (request.isForMainFrame) return false
        val host = request.url.host?.lowercase() ?: return true
        if (host == domain || host.endsWith(".$domain")) return false
        if (ServiceWebsiteDataCoordinator.site(host) == ServiceWebsiteDataCoordinator.site(domain)) return false
        val accept = request.requestHeaders.entries.firstOrNull { it.key.equals("Accept", ignoreCase = true) }?.value.orEmpty()
        return !(accept.startsWith("image/") || accept.startsWith("text/css") || accept.startsWith("font/"))
    }
}

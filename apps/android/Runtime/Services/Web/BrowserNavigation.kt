package ai.openox.ox.runtime.services.web

import ai.openox.ox.runtime.services.web.publicweb.PublicAddress
import okhttp3.HttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull

/** Which URLs service pages may load, as iOS BrowserNavigation: public HTTPS, about:, and loopback in debug builds. */
object BrowserNavigation {
    fun allowsServiceNavigation(url: String): Boolean {
        val scheme = url.substringBefore(':').lowercase()
        if (scheme == "about") return true
        val parsed = url.toHttpUrlOrNull() ?: return false
        if (scheme == "http" && ai.openox.ox.BuildConfig.DEBUG && isLoopback(parsed)) return true
        return scheme == "https"
    }

    /** Also checks that the host resolves only to public addresses, as iOS resolvesServiceNavigation. */
    suspend fun resolvesServiceNavigation(url: String): Boolean {
        if (!allowsServiceNavigation(url)) return false
        val parsed = url.toHttpUrlOrNull() ?: return true
        if (!parsed.isHttps) return true
        return runCatching { PublicAddress.require(parsed.host) }.isSuccess
    }

    suspend fun resolvesFrameNavigation(url: String): Boolean =
        url.substringBefore(':').lowercase() in setOf("data", "blob") || resolvesServiceNavigation(url)

    private fun isLoopback(url: HttpUrl): Boolean = url.host == "localhost" || url.host == "::1" || url.host.startsWith("127.")
}

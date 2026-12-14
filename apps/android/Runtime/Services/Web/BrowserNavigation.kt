package ai.openox.ox.runtime.services.web

import ai.openox.ox.runtime.services.web.publicweb.PublicAddress
import okhttp3.HttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull

/** Which URLs service pages may load, as iOS BrowserNavigation: public HTTPS, Tailscale .ts.net hosts, the user's own host, about:, and loopback in debug builds. */
object BrowserNavigation {
    fun allowsServiceNavigation(url: String, userHost: String? = null): Boolean {
        val scheme = url.substringBefore(':').lowercase()
        if (scheme == "about") return true
        val parsed = url.toHttpUrlOrNull() ?: return false
        if (scheme == "http" && ai.openox.ox.BuildConfig.DEBUG && isLoopback(parsed)) return true
        return scheme == "https"
    }

    /** Also checks that the host resolves only to public or Tailscale addresses unless the user opened it, as iOS resolvesServiceNavigation. */
    suspend fun resolvesServiceNavigation(url: String, userHost: String? = null): Boolean {
        if (!allowsServiceNavigation(url, userHost)) return false
        val parsed = url.toHttpUrlOrNull() ?: return true
        if (!parsed.isHttps || isUserHost(parsed, userHost)) return true
        if (PublicAddress.resolvesTailscaleHost(parsed)) return true
        return runCatching { PublicAddress.require(parsed.host) }.isSuccess
    }

    suspend fun resolvesFrameNavigation(url: String, userHost: String? = null): Boolean =
        url.substringBefore(':').lowercase() in setOf("data", "blob") || resolvesServiceNavigation(url, userHost)

    fun userHost(of: String): String? = of.toHttpUrlOrNull()?.host?.lowercase()

    private fun isUserHost(url: HttpUrl, userHost: String?): Boolean = userHost != null && url.host.lowercase() == userHost

    private fun isLoopback(url: HttpUrl): Boolean = url.host == "localhost" || url.host == "::1" || url.host.startsWith("127.")
}

package ai.openox.ox.runtime.services.web

import ai.openox.ox.diagnostics.OxLog
import ai.openox.ox.platform.models.AppConfiguration
import ai.openox.ox.platform.models.AppStateStore
import ai.openox.ox.runtime.storage.AppStoragePaths
import android.content.Context
import android.webkit.CookieManager
import android.webkit.WebSettings
import android.webkit.WebStorage
import android.webkit.WebView
import androidx.webkit.Profile
import androidx.webkit.ProfileStore
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import kotlin.coroutines.resume
import kotlinx.coroutines.suspendCancellableCoroutine
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull

class ServiceWebsiteDataCoordinator(private val application: Context) {
    private val profileName: String by lazy {
        val state = AppStateStore.get(AppStoragePaths(application))
        val profileID = state.value.activeProfileID
        if (profileID != null && state.value.websiteDataProfileID == null) runCatching { state.update { it.copy(websiteDataProfileID = profileID) } }
        val legacy = profileID == null || state.value.websiteDataProfileID == profileID
        val name = if (legacy) Profile.DEFAULT_PROFILE_NAME else "${AppConfiguration.websiteDataNamespace}/$profileID"
        OxLog.info("ServiceManager.dataStore", "outcome" to "created", "profile" to (profileID ?: "none"), "legacy" to legacy)
        name
    }

    fun makePageConfiguration(view: WebView) {
        if (WebViewFeature.isFeatureSupported(WebViewFeature.MULTI_PROFILE)) WebViewCompat.setProfile(view, profileName)
        view.settings.apply {
            javaScriptCanOpenWindowsAutomatically = true
            useWideViewPort = true
            loadWithOverviewMode = true
            userAgentString = desktopUserAgent(WebSettings.getDefaultUserAgent(application))
        }
    }

    fun cookieManager(): CookieManager =
        if (WebViewFeature.isFeatureSupported(WebViewFeature.MULTI_PROFILE)) ProfileStore.getInstance().getOrCreateProfile(profileName).cookieManager else CookieManager.getInstance()

    private fun webStorage(): WebStorage =
        if (WebViewFeature.isFeatureSupported(WebViewFeature.MULTI_PROFILE)) ProfileStore.getInstance().getOrCreateProfile(profileName).webStorage else WebStorage.getInstance()

    suspend fun visitedSites(): List<String> {
        val origins = origins()
        val sites = origins.mapNotNull { it.toHttpUrlOrNull()?.host?.let(::site) }.toSortedSet().toList()
        OxLog.info("ServiceManager.visitedSites", "records" to origins.size, "sites" to sites.size)
        return sites
    }

    suspend fun clear(domain: String, quiesce: (String) -> Unit) {
        val site = site(domain)
        quiesce(site)
        val storage = webStorage()
        val records = origins().filter { it.toHttpUrlOrNull()?.host?.let(::site) == site }
        records.forEach(storage::deleteOrigin)
        val cookies = clearCookies(site, records)
        OxLog.info("ServiceManager.clearWebsiteData", "domain" to domain, "site" to site, "records" to records.size, "cookies" to cookies)
    }

    private suspend fun origins(): List<String> = suspendCancellableCoroutine { continuation ->
        webStorage().getOrigins { origins -> continuation.resume(origins.orEmpty().values.mapNotNull { (it as? WebStorage.Origin)?.origin }) }
    }

    private fun clearCookies(site: String, origins: List<String>): Int {
        val manager = cookieManager()
        val urls = (origins + "https://$site" + "https://www.$site").distinct()
        val names = urls.flatMap { url -> manager.getCookie(url).orEmpty().split(';').map { it.substringBefore('=').trim() }.filter(String::isNotEmpty).map { url to it } }
        names.forEach { (url, name) ->
            val host = url.toHttpUrlOrNull()?.host ?: return@forEach
            listOf(host, ".$site").forEach { domain -> manager.setCookie(url, "$name=; Max-Age=0; Path=/; Domain=$domain") }
            manager.setCookie(url, "$name=; Max-Age=0; Path=/")
        }
        manager.flush()
        return names.map { it.second }.distinct().size
    }

    companion object {
        fun site(domain: String): String = registrableSite(domain) ?: domain.lowercase().trim('.')

        fun registrableSite(domain: String): String? {
            val normalized = domain.lowercase().trim('.')
            if (isIPAddress(normalized)) return normalized
            return WebsitePublicSuffixList.bundled?.effectiveTLDPlusOne(normalized) ?: "https://$normalized/".toHttpUrlOrNull()?.topPrivateDomain()
        }

        private fun isIPAddress(domain: String): Boolean {
            if (':' in domain) return true
            val labels = domain.split('.')
            return labels.size == 4 && labels.all { label -> label.toIntOrNull()?.takeIf { it in 0..255 }?.let { "$it" == label || label == "0" } == true }
        }

        private fun desktopUserAgent(mobile: String): String {
            val chrome = Regex("Chrome/[\\d.]+").find(mobile)?.value ?: "Chrome/120.0.0.0"
            return "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) $chrome Safari/537.36"
        }
    }
}

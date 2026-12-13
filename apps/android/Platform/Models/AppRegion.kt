package ai.openox.ox.platform.models

import ai.openox.ox.diagnostics.OxLog
import ai.openox.ox.runtime.storage.AppStoragePaths
import android.content.Context
import android.net.ConnectivityManager
import android.net.Network
import java.util.Locale
import java.util.concurrent.TimeUnit
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Deferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.async
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch
import okhttp3.CacheControl
import okhttp3.OkHttpClient
import okhttp3.Request

class AppRegion private constructor(context: Context) {
    private val connectivity = context.getSystemService(ConnectivityManager::class.java)
    private val state = AppStateStore.get(AppStoragePaths(context))
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private val http = OkHttpClient.Builder().callTimeout(8, TimeUnit.SECONDS).readTimeout(5, TimeUnit.SECONDS).build()
    private val _region: MutableStateFlow<String>
    val region: StateFlow<String>
    private var refreshTask: Deferred<String?>? = null
    private var monitoring = false
    @Volatile private var fixed = false

    init {
        val stored = state.value.region?.takeIf { it in REGIONS }
        _region = MutableStateFlow(stored ?: if (Locale.getDefault().country == "CN") CHINA else GLOBAL)
        region = _region.asStateFlow()
        OxLog.info("appRegion.ready", "region" to _region.value, "source" to if (stored == null) "locale-fallback" else "cached-network")
    }

    @Synchronized
    fun start() {
        if (monitoring) return
        monitoring = true
        connectivity.registerDefaultNetworkCallback(object : ConnectivityManager.NetworkCallback() {
            override fun onAvailable(network: Network) {
                scope.launch { refresh() }
            }
        })
    }

    suspend fun refresh() {
        if (fixed) return
        val task = synchronized(this) { refreshTask ?: scope.async { detect() }.also { refreshTask = it } }
        val detected = task.await()
        synchronized(this) { if (refreshTask === task) refreshTask = null }
        if (detected == null) {
            OxLog.warning("appRegion.detect.failed", "keeping" to _region.value)
            return
        }
        val previous = _region.value
        _region.value = detected
        runCatching { state.update { it.copy(region = detected) } }.onFailure { OxLog.error("appRegion.save.failed", it) }
        OxLog.info("appRegion.detected", "region" to detected, "changed" to (previous != detected))
    }

    @Synchronized
    fun setForTesting(value: String) {
        fixed = true
        refreshTask?.cancel()
        refreshTask = null
        _region.value = value
        runCatching { state.update { it.copy(region = value) } }.onFailure { OxLog.error("appRegion.save.failed", it) }
        OxLog.info("appRegion.fixed", "region" to value)
    }

    private fun detect(): String? = runCatching {
        val request = Request.Builder().url(DETECTION_URL).cacheControl(CacheControl.FORCE_NETWORK).build()
        http.newCall(request).execute().use { response ->
            val body = response.body.bytes().takeIf { response.code == 200 && it.size <= 8_192 }?.decodeToString() ?: return null
            val location = body.lineSequence().firstOrNull { it.startsWith("loc=") }?.removePrefix("loc=")?.uppercase()?.takeIf { it.length == 2 } ?: return null
            if (location == "CN") CHINA else GLOBAL
        }
    }.getOrNull()

    companion object {
        const val GLOBAL = "global"
        const val CHINA = "china"
        val REGIONS = listOf(GLOBAL, CHINA)
        private const val DETECTION_URL = "https://cloudflare.com/cdn-cgi/trace"

        @Volatile
        private var instance: AppRegion? = null

        fun get(context: Context): AppRegion = instance ?: synchronized(this) { instance ?: AppRegion(context.applicationContext).also { instance = it } }
    }
}

package ai.openox.ox.platform

import ai.openox.ox.BuildConfig
import android.annotation.SuppressLint
import android.content.Context
import android.os.Build
import android.provider.Settings

object Device {
    const val HOST_KIND = "android"
    val hostMode: String get() = if (Build.FINGERPRINT.startsWith("generic") || Build.HARDWARE in setOf("goldfish", "ranchu")) "simulator" else "device"

    @Volatile
    var id: String = "unknown"
        private set

    val qualifiedID: String get() = "$HOST_KIND:$id"
    val name: String get() = Build.MODEL
    val localAgentName: String get() = "This device"

    private val internalIDs: Set<String> = emptySet()

    val isInternal: Boolean get() = BuildConfig.DEBUG || id in internalIDs

    @SuppressLint("HardwareIds")
    fun attach(context: Context) {
        id = Settings.Secure.getString(context.contentResolver, Settings.Secure.ANDROID_ID)?.uppercase() ?: "unknown"
    }
}

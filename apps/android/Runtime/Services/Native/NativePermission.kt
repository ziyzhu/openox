package ai.openox.ox.runtime.services.native

import ai.openox.ox.diagnostics.OxLog
import android.Manifest
import android.content.Context
import android.content.pm.PackageManager
import android.os.Build
import androidx.core.content.ContextCompat
import androidx.core.content.edit
import kotlinx.coroutines.CompletableDeferred

enum class NativePermissionState(val raw: String) { Granted("granted"), Denied("denied"), NotDetermined("notDetermined") }

/**
 * A native service's OS permission, as iOS NativePermission, mapped to Android runtime permissions and requested
 * through the foreground activity. Android has no separate Reminders store; reminders are calendar events.
 */
enum class NativePermission(val raw: String, val manifest: List<String>) {
    Location("location", listOf(Manifest.permission.ACCESS_COARSE_LOCATION)),
    Notifications("notifications", if (Build.VERSION.SDK_INT >= 33) listOf(Manifest.permission.POST_NOTIFICATIONS) else emptyList()),
    Calendar("calendar", listOf(Manifest.permission.READ_CALENDAR, Manifest.permission.WRITE_CALENDAR)),
    Reminders("reminders", listOf(Manifest.permission.READ_CALENDAR, Manifest.permission.WRITE_CALENDAR)),
    Contacts("contacts", listOf(Manifest.permission.READ_CONTACTS)),
    Bluetooth("bluetooth", emptyList()),
    Health("health", emptyList());

    fun state(context: Context): NativePermissionState = when {
        this == Bluetooth || this == Health -> NativePermissionState.Denied
        manifest.all { ContextCompat.checkSelfPermission(context, it) == PackageManager.PERMISSION_GRANTED } -> NativePermissionState.Granted
        manifest.any { it in asked(context) } -> NativePermissionState.Denied
        else -> NativePermissionState.NotDetermined
    }

    suspend fun request(context: Context): NativePermissionState {
        if (state(context) == NativePermissionState.Granted || manifest.isEmpty()) return state(context)
        val launch = launcher ?: return state(context)
        val result = CompletableDeferred<Map<String, Boolean>>()
        pending?.cancel()
        pending = result
        launch(manifest.toTypedArray())
        val granted = try { result.await() } finally { if (pending === result) pending = null }
        context.getSharedPreferences(STORE, Context.MODE_PRIVATE).edit { putStringSet(ASKED, asked(context) + manifest) }
        OxLog.info("nativePermission.request", "permission" to raw, "granted" to granted.values.all { it })
        return state(context)
    }

    companion object {
        private const val STORE = "native-permissions"
        private const val ASKED = "asked"

        @Volatile private var launcher: ((Array<String>) -> Unit)? = null
        @Volatile private var pending: CompletableDeferred<Map<String, Boolean>>? = null

        fun of(raw: String?): NativePermission? = entries.firstOrNull { it.raw == raw }

        fun attach(launch: (Array<String>) -> Unit) { launcher = launch }

        fun detach(launch: (Array<String>) -> Unit) { if (launcher === launch) launcher = null }

        fun deliver(result: Map<String, Boolean>) { pending?.complete(result) }

        private fun asked(context: Context): Set<String> = context.getSharedPreferences(STORE, Context.MODE_PRIVATE).getStringSet(ASKED, emptySet()).orEmpty()
    }
}

package ai.openox.ox.runtime.services.native

import android.content.Context
import androidx.core.app.NotificationManagerCompat

/** Whether Ox may post notifications, as iOS UNAuthorizationStatus.allowsDelivery. */
object NotificationAuthorization {
    fun allowsDelivery(context: Context): Boolean = NotificationManagerCompat.from(context).areNotificationsEnabled() &&
        NativePermission.Notifications.state(context) == NativePermissionState.Granted
}

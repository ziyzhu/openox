package ai.openox.ox.runtime.services.native

import ai.openox.ox.R
import ai.openox.ox.diagnostics.OxLog
import ai.openox.ox.platform.models.ISODate
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.work.CoroutineWorker
import androidx.work.OneTimeWorkRequestBuilder
import androidx.work.WorkManager
import androidx.work.WorkerParameters
import androidx.work.workDataOf
import java.time.Instant
import java.util.UUID
import java.util.concurrent.TimeUnit
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

/** Schedules and delivers local notifications, as iOS NotificationProvider, using WorkManager for the timer. */
class NotificationProvider(private val context: Context) {
    class NotifyError(message: String) : Exception(message)

    suspend fun schedule(title: String, body: String?, fireAt: String?, inSeconds: Double?): JsonObject {
        val date = fireDate(fireAt, inSeconds)
        if (NativePermission.Notifications.request(context) != NativePermissionState.Granted || !NotificationManagerCompat.from(context).areNotificationsEnabled()) {
            throw NotifyError("Notifications are off for Ox. Ask the user to enable them in Settings › Apps › Ox › Notifications, then try again.")
        }
        val id = UUID.randomUUID().toString().uppercase()
        val request = OneTimeWorkRequestBuilder<Delivery>()
            .setInitialDelay(maxOf(0, date.toEpochMilli() - System.currentTimeMillis()), TimeUnit.MILLISECONDS)
            .setInputData(workDataOf(TITLE to title, BODY to body?.trim().orEmpty()))
            .addTag(tag(id))
            .build()
        WorkManager.getInstance(context).enqueue(request)
        OxLog.info("notification.schedule", "id" to id, "fireAt" to ISODate.string(date))
        return buildJsonObject {
            put("id", id)
            put("fireAt", ISODate.string(date))
        }
    }

    fun cancel(id: String) {
        WorkManager.getInstance(context).cancelAllWorkByTag(tag(id))
        OxLog.info("notification.cancel", "id" to id)
    }

    /** Posts a notification now when allowed, as iOS NotificationProvider.deliverIfAuthorized. */
    fun deliverIfAuthorized(identifier: String, title: String, body: String, conversation: String? = null): Boolean {
        if (!NotificationAuthorization.allowsDelivery(context)) return false
        post(context, identifier.hashCode(), title, body, conversation)
        return true
    }

    fun dismiss(identifier: String) = NotificationManagerCompat.from(context).cancel(identifier.hashCode())

    private fun fireDate(fireAt: String?, inSeconds: Double?): Instant {
        if (inSeconds != null) {
            if (inSeconds <= 0) throw NotifyError("The fire time is in the past; schedule a future time.")
            return Instant.now().plusMillis((inSeconds * 1000).toLong())
        }
        val text = fireAt?.trim()?.takeIf { it.isNotEmpty() } ?: throw NotifyError("Provide either 'inSeconds' (a positive number) or 'fireAt' (an ISO-8601 timestamp).")
        val date = ISODate.parse(text) ?: throw NotifyError("'fireAt' must be an ISO-8601 timestamp, e.g. 2026-06-25T09:00:00Z.")
        if (!date.isAfter(Instant.now())) throw NotifyError("The fire time is in the past; schedule a future time.")
        return date
    }

    /** Delivers a scheduled notification when its delay elapses. */
    class Delivery(context: Context, parameters: WorkerParameters) : CoroutineWorker(context, parameters) {
        override suspend fun doWork(): Result {
            if (NotificationAuthorization.allowsDelivery(applicationContext)) {
                post(applicationContext, id.hashCode(), inputData.getString(TITLE).orEmpty(), inputData.getString(BODY).orEmpty(), null)
            }
            return Result.success()
        }
    }

    companion object {
        const val CHANNEL = "ox.notifications"
        const val CONVERSATION_EXTRA = "ox.conversation"
        private const val TITLE = "title"
        private const val BODY = "body"

        private fun tag(id: String) = "ox.notification.$id"

        fun post(context: Context, id: Int, title: String, body: String, conversation: String?) {
            val manager = context.getSystemService(NotificationManager::class.java)
            manager.createNotificationChannel(NotificationChannel(CHANNEL, context.getString(R.string.app_name), NotificationManager.IMPORTANCE_DEFAULT))
            val open = context.packageManager.getLaunchIntentForPackage(context.packageName)?.apply {
                flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP
                conversation?.let { putExtra(CONVERSATION_EXTRA, it) }
            }
            val notification = NotificationCompat.Builder(context, CHANNEL)
                .setSmallIcon(R.drawable.ic_launcher_monochrome)
                .setContentTitle(title)
                .apply { if (body.isNotEmpty()) setContentText(body).setStyle(NotificationCompat.BigTextStyle().bigText(body)) }
                .setAutoCancel(true)
                .apply { open?.let { setContentIntent(PendingIntent.getActivity(context, id, it, PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)) } }
                .build()
            if (NotificationAuthorization.allowsDelivery(context)) {
                @Suppress("MissingPermission")
                NotificationManagerCompat.from(context).notify(id, notification)
            }
        }
    }
}

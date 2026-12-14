package ai.openox.ox.runtime.services.native

import ai.openox.ox.diagnostics.OxLog
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull

internal suspend fun NativeServiceOperations.scheduleNotification(title: String?, body: String?, fireAt: String?, inSeconds: Double?): JsonElement {
    val clean = title?.trim()?.takeIf { it.isNotEmpty() } ?: fail("ios:notifications:schedule: 'title' is required.")
    val scheduled = provider { notifications.schedule(clean, body, fireAt, inSeconds) }
    OxLog.info("bridge.notification.schedule", "id" to (scheduled["id"] as? JsonPrimitive)?.contentOrNull, "fireAt" to (scheduled["fireAt"] as? JsonPrimitive)?.contentOrNull)
    return scheduled
}

internal fun NativeServiceOperations.cancelNotification(id: String?): JsonElement {
    val clean = id?.trim()?.takeIf { it.isNotEmpty() } ?: fail("ios:notifications:cancel: 'id' is required.")
    OxLog.info("bridge.notification.cancel", "id" to clean)
    notifications.cancel(clean)
    return JsonNull
}

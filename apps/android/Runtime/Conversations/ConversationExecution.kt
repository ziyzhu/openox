package ai.openox.ox.runtime.conversations

import ai.openox.ox.diagnostics.OxLog
import ai.openox.ox.platform.models.L10n
import ai.openox.ox.runtime.LocalHost
import ai.openox.ox.runtime.services.native.NotificationProvider
import androidx.lifecycle.DefaultLifecycleObserver
import androidx.lifecycle.LifecycleOwner
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

enum class ConversationAttention(val raw: String) {
    InputNeeded("inputNeeded"),
    PermissionNeeded("permissionNeeded"),
    LoginNeeded("loginNeeded"),
    VerificationNeeded("verificationNeeded"),
    PaymentNeeded("paymentNeeded");

    val body: String get() = L10n.string(
        when (this) {
            InputNeeded -> "Input needed"
            PermissionNeeded -> "Permission needed"
            LoginNeeded -> "Login needed"
            VerificationNeeded -> "Verification needed"
            PaymentNeeded -> "Payment needed"
        },
    )
}

object ConversationFeedback {
    @Volatile
    var isBackground: Boolean = true
        private set

    val observer: DefaultLifecycleObserver = object : DefaultLifecycleObserver {
        override fun onStart(owner: LifecycleOwner) {
            isBackground = false
        }

        override fun onStop(owner: LifecycleOwner) {
            isBackground = true
        }
    }
}

internal suspend fun LocalHost.announce(conversation: Int, attention: ConversationAttention, key: String): String? {
    if (!ConversationFeedback.isBackground) return null
    val identifier = "conversation.attention.${identifier(conversation)}.$key"
    val title = runCatching {
        (((runtime.command(buildJsonObject {
            put("action", "applicationSummary")
            put("reference", reference(conversation))
        }) as? JsonObject)?.get("item") as? JsonObject)?.get("presentation") as? JsonObject)?.text("title")
    }.getOrNull().orEmpty()
    val delivered = NotificationProvider(application).deliverIfAuthorized(identifier, title, attention.body, identifier(conversation))
    OxLog.info("Conversation.attentionNotify", "conversation" to conversation, "attention" to attention.raw, "delivered" to delivered)
    return identifier.takeIf { delivered }
}

internal fun LocalHost.dismissAttention(identifier: String) = NotificationProvider(application).dismiss(identifier)

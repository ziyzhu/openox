package ai.openox.ox.runtime.services.native

import ai.openox.ox.diagnostics.OxLog
import android.content.Context
import android.content.Intent
import android.net.Uri
import androidx.core.net.toUri
import ai.openox.ox.runtime.conversations.MessageComposeError

/** Opens the SMS app with recipients and body for the user to review and send, as iOS MessageComposer. */
object MessageComposer {
    fun canSend(context: Context): Boolean = Intent(Intent.ACTION_SENDTO, "smsto:".toUri()).resolveActivity(context.packageManager) != null

    /** Android cannot report whether the user sent the message, so an opened composer reports "opened". */
    fun present(context: Context, recipients: List<String>, body: String?): String {
        if (!canSend(context)) throw IllegalStateException(MessageComposeError.Unavailable.errorDescription)
        val intent = Intent(Intent.ACTION_SENDTO, "smsto:${recipients.joinToString(";") { Uri.encode(it) }}".toUri())
            .putExtra("sms_body", body.orEmpty())
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        runCatching { context.startActivity(intent) }.onFailure { throw IllegalStateException(MessageComposeError.NoPresenter.errorDescription, it) }
        OxLog.info("messageComposer.present", "recipients" to recipients.size, "hasBody" to !body.isNullOrEmpty())
        return "opened"
    }
}

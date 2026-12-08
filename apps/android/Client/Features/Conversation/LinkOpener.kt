package ai.openox.ox.client.features.conversation

import ai.openox.ox.diagnostics.OxLog
import ai.openox.ox.diagnostics.LogPrivacy
import android.content.ActivityNotFoundException
import android.content.Context
import android.content.Intent
import androidx.browser.customtabs.CustomTabsIntent
import androidx.compose.runtime.Composable
import androidx.compose.runtime.compositionLocalOf
import androidx.compose.runtime.remember
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.UriHandler
import androidx.core.net.toUri
import java.net.URI
import java.net.URLDecoder

/** Routes a link tapped in a conversation; the conversation page provides one that can open its files. */
class LinkRouter(private val route: (String) -> Unit) {
    operator fun invoke(url: String) = route(url)
}

val LocalConversationLinkHandler = compositionLocalOf<LinkRouter?> { null }

/** Reads a conversation's files over files.download for inline previews, as iOS ConversationFileResolver. */
class ConversationFileResolver(val conversationID: String, val read: suspend (FileRef) -> ByteArray)

val LocalConversationFileResolver = compositionLocalOf<ConversationFileResolver?> { null }

/** Where a link in a conversation leads, as iOS ConversationLinkDestination. */
sealed interface ConversationLinkDestination {
    data class Web(val url: String) : ConversationLinkDestination
    data class External(val url: String) : ConversationLinkDestination
    data class ConversationFile(val name: String) : ConversationLinkDestination
    data class File(val path: String) : ConversationLinkDestination
    data class Unsupported(val url: String) : ConversationLinkDestination

    companion object {
        operator fun invoke(url: String): ConversationLinkDestination {
            val uri = runCatching { URI(url) }.getOrNull()
            return when (uri?.scheme?.lowercase()) {
                "http", "https" -> Web(url)
                "tel", "mailto", "sms", "facetime", "facetime-audio" -> External(url)
                null -> {
                    val path = runCatching { URLDecoder.decode(url.replace("+", "%2B"), "UTF-8") }.getOrDefault(url)
                    if (path.isEmpty()) Unsupported(url) else File(path)
                }
                "sandbox" -> {
                    val name = url.substringAfterLast('/').let { runCatching { URLDecoder.decode(it.replace("+", "%2B"), "UTF-8") }.getOrDefault(it) }
                    if (name.isEmpty()) Unsupported(url) else ConversationFile(name)
                }
                else -> Unsupported(url)
            }
        }
    }
}

/** Opens web links in a Custom Tab and phone, mail and message links in their apps, as iOS LinkOpener. */
object LinkOpener {
    fun open(context: Context, url: String, onFailure: (() -> Unit)? = null): Boolean {
        when (ConversationLinkDestination(url)) {
            is ConversationLinkDestination.External -> {
                val opened = start(context, Intent(Intent.ACTION_VIEW, url.toUri()))
                OxLog.info("LinkOpener.open", "disposition" to "external", "scheme" to url.substringBefore(':'), "opened" to opened)
                if (!opened) onFailure?.invoke()
                return true
            }
            is ConversationLinkDestination.Web -> {
                OxLog.info("LinkOpener.open", "disposition" to "browser", "url" to LogPrivacy.url(url))
                val tab = CustomTabsIntent.Builder().build().apply { intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK) }
                return try {
                    tab.launchUrl(context, url.toUri())
                    true
                } catch (_: ActivityNotFoundException) {
                    start(context, Intent(Intent.ACTION_VIEW, url.toUri()))
                }
            }
            else -> {
                OxLog.warning("LinkOpener.rejected", "url" to LogPrivacy.url(url))
                return false
            }
        }
    }

    private fun start(context: Context, intent: Intent): Boolean = try {
        context.startActivity(intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
        true
    } catch (_: ActivityNotFoundException) {
        false
    }
}

@Composable
internal fun rememberConversationUriHandler(): UriHandler {
    val context = LocalContext.current
    val router = LocalConversationLinkHandler.current
    return remember(context, router) {
        object : UriHandler {
            override fun openUri(uri: String) {
                if (router != null) router(uri) else LinkOpener.open(context, uri)
            }
        }
    }
}

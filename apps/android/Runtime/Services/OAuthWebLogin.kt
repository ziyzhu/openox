package ai.openox.ox.runtime.services

import ai.openox.ox.android.MainActivity
import ai.openox.ox.diagnostics.OxLog
import ai.openox.ox.platform.models.L10n
import android.app.ActivityManager
import android.content.Context
import android.content.Intent
import android.net.Uri
import androidx.browser.customtabs.CustomTabsIntent
import androidx.core.net.toUri
import java.io.IOException
import java.net.InetAddress
import java.net.ServerSocket
import java.net.SocketTimeoutException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull

/**
 * Opens an authorization page in a Custom Tab and waits for its loopback redirect, as iOS OAuthWebLogin.present.
 * Returns the callback URI, or null when the user does not finish within ten minutes.
 */
object OAuthWebLogin {
    suspend fun present(context: Context, authorizeUrl: Uri, redirect: String): Uri? = withContext(Dispatchers.IO) {
        val target = redirect.toUri()
        val host = target.host ?: return@withContext null
        val port = target.port.takeIf { it > 0 } ?: return@withContext null
        val server = try {
            ServerSocket(port, 4, InetAddress.getByName(if (host == "localhost") "127.0.0.1" else host))
        } catch (error: IOException) {
            OxLog.warning("oauth.callback.busy", "port" to port)
            return@withContext null
        }
        server.use {
            server.soTimeout = ACCEPT_MS
            withContext(Dispatchers.Main) {
                CustomTabsIntent.Builder().build().apply { intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK) }.launchUrl(context, authorizeUrl)
            }
            val callback = withTimeoutOrNull(WAIT_MS) {
                var received: Uri? = null
                while (received == null) {
                    ensureActive()
                    val connection = try {
                        server.accept()
                    } catch (_: SocketTimeoutException) {
                        continue
                    }
                    received = connection.use { socket ->
                        socket.soTimeout = REQUEST_MS
                        val path = runCatching { socket.getInputStream().bufferedReader().readLine() }.getOrNull()?.split(' ')?.getOrNull(1)
                        val uri = path?.let { "${target.scheme}://$host:$port$it".toUri() }?.takeIf { it.path == target.path }
                        val body = if (uri != null) donePage(context.packageName) else "Not found"
                        val head = "HTTP/1.1 ${if (uri != null) "200 OK" else "404 Not Found"}\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: ${body.toByteArray().size}\r\nConnection: close\r\n\r\n"
                        runCatching { socket.getOutputStream().apply { write((head + body).toByteArray()) }.flush() }
                        uri
                    }
                }
                received
            }
            withContext(Dispatchers.Main) {
                context.startActivity(Intent(context, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP))
            }
            // Android blocks background apps from the network, so the token exchange must wait until Ox is in front again.
            withTimeoutOrNull(FOREGROUND_MS) {
                while (!foreground()) delay(100)
            }
            callback
        }
    }

    private fun foreground(): Boolean = ActivityManager.RunningAppProcessInfo().also(ActivityManager::getMyMemoryState).importance <= ActivityManager.RunningAppProcessInfo.IMPORTANCE_FOREGROUND

    /** Android blocks a background app from reopening itself, so the page returns the user to Ox through its URL scheme. */
    private fun donePage(scheme: String): String {
        val back = "$scheme://oauth-return"
        return "<!doctype html><html><head><meta charset=\"utf-8\"><meta name=\"viewport\" content=\"width=device-width,initial-scale=1\"><title>Ox</title></head>" +
            "<body style=\"font:400 17px/1.45 sans-serif;text-align:center;padding:3rem 1.5rem;color:#000000;background:#f5f5f5\">" +
            "<h2>${L10n.string("Log in")}</h2><p><a href=\"$back\">${L10n.string("Return to Ox to continue.")}</a></p><script>location.href=\"$back\"</script></body></html>"
    }

    private const val FOREGROUND_MS = 120_000L
    private const val WAIT_MS = 600_000L
    private const val ACCEPT_MS = 500
    private const val REQUEST_MS = 5_000
}

package ai.openox.ox.android

import ai.openox.ox.diagnostics.OxLog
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
                        val body = if (uri != null) DONE_PAGE else "Not found"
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
            callback
        }
    }

    private const val WAIT_MS = 600_000L
    private const val ACCEPT_MS = 500
    private const val REQUEST_MS = 5_000
    private const val DONE_PAGE = "<!doctype html><meta name=viewport content=\"width=device-width\"><title>Ox</title><body style=\"font-family:sans-serif;padding:24px\"><h3>You can return to Ox.</h3>"
}

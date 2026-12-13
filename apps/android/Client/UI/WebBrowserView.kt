package ai.openox.ox.client.ui

import ai.openox.ox.R
import android.content.MutableContextWrapper
import android.view.ViewGroup
import android.webkit.WebView
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.material.icons.automirrored.filled.ArrowForward
import androidx.compose.material.icons.filled.Close
import androidx.compose.material.icons.filled.Refresh
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.viewinterop.AndroidView
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull

object WebBrowserAddress {
    fun url(address: String): String? {
        val value = address.trim()
        if (value.isEmpty() || value.any { it.isWhitespace() }) return null
        val url = (if ("://" in value) value else "https://$value").toHttpUrlOrNull() ?: return null
        return url.takeIf { it.host.isNotEmpty() && it.username.isEmpty() && it.password.isEmpty() }?.toString()
    }
}

class WebBrowserNavigation(val goBack: () -> Unit, val goForward: () -> Unit, val reload: () -> Unit)

@Composable
fun WebBrowserView(
    page: WebView,
    pageContext: MutableContextWrapper,
    title: String,
    close: Pair<String, () -> Unit>,
    modifier: Modifier = Modifier,
    navigation: WebBrowserNavigation? = null,
    header: @Composable () -> Unit = {},
) {
    Column(modifier) {
        Row(modifier = Modifier.fillMaxWidth().padding(horizontal = OxSpacing.lg, vertical = OxSpacing.sm), verticalAlignment = Alignment.CenterVertically) {
            GlassCircleButton(Icons.Filled.Close, stringResource(R.string.close), close.first, onClick = close.second)
            Text(
                title,
                style = MaterialTheme.typography.titleSmall,
                textAlign = TextAlign.Center,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier.weight(1f).testTag("browser.host"),
            )
            Box(Modifier.size(OxSpacing.touch))
        }
        header()
        HostedWebView(page, pageContext, Modifier.weight(1f).fillMaxWidth())
        navigation?.let { controls ->
            Row(modifier = Modifier.fillMaxWidth().padding(horizontal = OxSpacing.sm), verticalAlignment = Alignment.CenterVertically) {
                IconButton(onClick = controls.goBack, modifier = Modifier.testTag("serviceHandoff.back")) {
                    Icon(Icons.AutoMirrored.Filled.ArrowBack, stringResource(R.string.back))
                }
                IconButton(onClick = controls.goForward, modifier = Modifier.testTag("serviceHandoff.forward")) {
                    Icon(Icons.AutoMirrored.Filled.ArrowForward, stringResource(R.string.browser_forward))
                }
                Spacer(Modifier.weight(1f))
                IconButton(onClick = controls.reload, modifier = Modifier.testTag("serviceBrowser.reloadOrStop")) {
                    Icon(Icons.Filled.Refresh, stringResource(R.string.service_reload))
                }
            }
        }
    }
}

@Composable
fun HostedWebView(view: WebView, context: MutableContextWrapper, modifier: Modifier) {
    AndroidView(
        factory = { host ->
            context.baseContext = host
            (view.parent as? ViewGroup)?.removeView(view)
            view
        },
        modifier = modifier,
    )
}

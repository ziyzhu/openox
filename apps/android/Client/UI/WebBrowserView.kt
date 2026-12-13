package ai.openox.ox.client.ui

import ai.openox.ox.R
import android.content.MutableContextWrapper
import android.view.ViewGroup
import android.webkit.WebView
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Close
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
import androidx.core.net.toUri

@Composable
fun WebBrowserView(page: WebView, pageContext: MutableContextWrapper, fallbackHost: String, close: Pair<String, () -> Unit>, modifier: Modifier = Modifier) {
    Column(modifier) {
        Row(modifier = Modifier.fillMaxWidth().padding(horizontal = OxSpacing.lg, vertical = OxSpacing.sm), verticalAlignment = Alignment.CenterVertically) {
            GlassCircleButton(Icons.Filled.Close, stringResource(R.string.close), close.first, onClick = close.second)
            Text(
                page.url?.toUri()?.host ?: fallbackHost,
                style = MaterialTheme.typography.titleSmall,
                textAlign = TextAlign.Center,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier.weight(1f).testTag("browser.host"),
            )
            Box(Modifier.size(OxSpacing.touch))
        }
        AndroidView(
            factory = { context ->
                pageContext.baseContext = context
                (page.parent as? ViewGroup)?.removeView(page)
                page
            },
            modifier = Modifier.weight(1f).fillMaxWidth(),
        )
    }
}

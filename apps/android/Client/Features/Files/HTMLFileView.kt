package ai.openox.ox.client.features.files

import ai.openox.ox.R
import ai.openox.ox.client.ui.CellularAutomatonLoader
import ai.openox.ox.client.ui.LocalOxColors
import ai.openox.ox.client.ui.OxSpacing
import ai.openox.ox.diagnostics.OxLog
import android.annotation.SuppressLint
import android.content.ActivityNotFoundException
import android.content.Context
import android.content.Intent
import android.webkit.WebResourceRequest
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.viewinterop.AndroidView
import kotlinx.coroutines.CancellationException

data class HTMLFileDocument(val source: String, val byteCount: Int)

@Composable
fun HTMLFileView(source: FilePreviewSource, insets: PaddingValues) {
    var phase by remember(source.file) { mutableStateOf<HTMLFilePhase>(HTMLFilePhase.Loading) }
    LaunchedEffect(source.file) {
        phase = try {
            val text = source.readText()
            val document = HTMLFileDocument(text, text.encodeToByteArray().size)
            OxLog.info("HTMLFileView.load", "filename" to source.file.name, "bytes" to document.byteCount)
            HTMLFilePhase.Ready(document)
        } catch (error: CancellationException) {
            throw error
        } catch (error: Exception) {
            OxLog.error("HTMLFileView.load", error, "filename" to source.file.name)
            HTMLFilePhase.Failed(error.message.orEmpty())
        }
    }
    when (val current = phase) {
        HTMLFilePhase.Loading -> HTMLFileLoadingView()
        is HTMLFilePhase.Ready -> HTMLFileWebView(current.document, Modifier.fillMaxSize().padding(insets))
        is HTMLFilePhase.Failed -> FileUnavailable(current.message)
    }
}

private sealed interface HTMLFilePhase {
    data object Loading : HTMLFilePhase
    data class Ready(val document: HTMLFileDocument) : HTMLFilePhase
    data class Failed(val message: String) : HTMLFilePhase
}

@Composable
private fun HTMLFileLoadingView() {
    val label = stringResource(R.string.loading_file)
    Column(
        Modifier.fillMaxSize().clearAndSetSemantics { contentDescription = label },
        verticalArrangement = Arrangement.spacedBy(OxSpacing.sm, Alignment.CenterVertically),
        horizontalAlignment = Alignment.CenterHorizontally,
    ) {
        CellularAutomatonLoader()
        Text(label, style = MaterialTheme.typography.bodySmall, color = LocalOxColors.current.muted)
    }
}

@SuppressLint("SetJavaScriptEnabled")
@Composable
private fun HTMLFileWebView(document: HTMLFileDocument, modifier: Modifier) {
    AndroidView(
        factory = { context ->
            OxLog.info("HTMLFileWebView.loading", "bytes" to document.byteCount)
            WebView(context).apply {
                settings.javaScriptEnabled = true
                settings.allowFileAccess = false
                settings.allowContentAccess = false
                setBackgroundColor(android.graphics.Color.TRANSPARENT)
                webViewClient = FileNavigationDecider(context)
                loadDataWithBaseURL(null, document.source, "text/html", "utf-8", null)
            }
        },
        onRelease = { it.destroy() },
        modifier = modifier.testTag("files.html.ready"),
    )
}

private class FileNavigationDecider(private val context: Context) : WebViewClient() {
    override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
        val url = request.url
        val scheme = url.scheme.orEmpty().lowercase()
        if (scheme in setOf("http", "https", "mailto", "tel")) {
            OxLog.info("HTMLFileWebView.external", "scheme" to scheme, "host" to url.host.orEmpty())
            try {
                context.startActivity(Intent(Intent.ACTION_VIEW, url).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
            } catch (error: ActivityNotFoundException) {
                OxLog.warning("HTMLFileWebView.external.failed", error, "scheme" to scheme)
            }
        } else {
            OxLog.info("HTMLFileWebView.blocked", "scheme" to scheme.ifEmpty { "none" })
        }
        return true
    }

    override fun onPageFinished(view: WebView, url: String?) {
        OxLog.info("HTMLFileWebView.ready")
    }
}

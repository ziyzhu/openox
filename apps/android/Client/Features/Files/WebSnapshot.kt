package ai.openox.ox.client.features.files

import android.annotation.SuppressLint
import android.content.Context
import android.graphics.Bitmap
import android.graphics.Canvas
import android.view.View
import android.webkit.WebResourceRequest
import android.webkit.WebView
import android.webkit.WebViewClient
import kotlin.coroutines.resume
import kotlin.coroutines.resumeWithException
import kotlin.math.min
import kotlin.math.roundToInt
import kotlin.time.Duration.Companion.seconds
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeout
import androidx.core.graphics.createBitmap

class WebSnapshot private constructor(context: Context, private val widthPx: Int) {
    class SnapshotError(message: String) : Exception(message)

    @SuppressLint("SetJavaScriptEnabled")
    private val webView = WebView(context.applicationContext).apply {
        settings.javaScriptEnabled = true
        settings.allowFileAccess = false
        settings.allowContentAccess = false
        settings.blockNetworkLoads = true
        setLayerType(View.LAYER_TYPE_SOFTWARE, null)
        val height = (widthPx * MAXIMUM_SVG_ASPECT).roundToInt()
        measure(View.MeasureSpec.makeMeasureSpec(widthPx, View.MeasureSpec.EXACTLY), View.MeasureSpec.makeMeasureSpec(height, View.MeasureSpec.EXACTLY))
        layout(0, 0, widthPx, height)
    }

    private suspend fun render(html: String): Bitmap = try {
        withTimeout(5.seconds) {
            suspendCancellableCoroutine { continuation ->
                webView.webViewClient = object : WebViewClient() {
                    override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean = request.url.toString() != "about:blank"

                    override fun onPageFinished(view: WebView, url: String?) {
                        view.evaluateJavascript(SVG_MEASUREMENT) { value ->
                            val measured = value?.trim('[', ']')?.split(',')?.mapNotNull { it.trim().toFloatOrNull() }.orEmpty()
                            if (measured.size != 2 || measured[0] <= 0 || measured[1] <= 0) {
                                if (continuation.isActive) continuation.resumeWithException(SnapshotError("The SVG has no size"))
                                return@evaluateJavascript
                            }
                            view.postVisualStateCallback(0, object : WebView.VisualStateCallback() {
                                override fun onComplete(requestId: Long) {
                                    if (continuation.isActive) continuation.resume(snapshot(measured[0], measured[1]))
                                }
                            })
                        }
                    }
                }
                webView.loadDataWithBaseURL(null, POLICY + html, "text/html", "utf-8", null)
            }
        }
    } finally {
        webView.stopLoading()
        webView.destroy()
    }

    private fun snapshot(cssWidth: Float, cssHeight: Float): Bitmap {
        val density = webView.resources.displayMetrics.density
        val width = min(widthPx, (cssWidth * density).roundToInt()).coerceAtLeast(1)
        val height = min(webView.height, (cssHeight * density).roundToInt()).coerceAtLeast(1)
        return createBitmap(width, height).also { webView.draw(Canvas(it)) }
    }

    companion object {
        const val MAXIMUM_SVG_BYTES = 4 * 1_024 * 1_024
        private const val MAXIMUM_SVG_ASPECT = 2f
        private const val POLICY = "<meta http-equiv=\"Content-Security-Policy\" content=\"default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:\">"
        private const val SVG_MEASUREMENT = """(() => {
            const r = document.querySelector('svg')?.getBoundingClientRect();
            if (!r || r.width <= 0 || r.height <= 0) return [];
            const scale = Math.min(1, window.innerHeight / r.height);
            document.body.style.transformOrigin = '0 0';
            document.body.style.transform = `scale(${'$'}{scale})`;
            return [r.width * scale, r.height * scale];
        })()"""

        suspend fun image(context: Context, svg: ByteArray, widthPx: Int, style: String = "html{background:#fff}"): Bitmap = withContext(Dispatchers.Main) {
            if (svg.size > MAXIMUM_SVG_BYTES) throw SnapshotError("The SVG is too large")
            val page = "<meta name=\"viewport\" content=\"width=device-width,initial-scale=1\"><style>body{margin:0}svg{display:block;max-width:100%;height:auto}$style</style>" + svg.decodeToString()
            WebSnapshot(context, widthPx).render(page)
        }
    }
}

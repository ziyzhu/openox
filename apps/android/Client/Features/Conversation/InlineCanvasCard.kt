package ai.openox.ox.client.features.conversation

import ai.openox.ox.R
import ai.openox.ox.client.ui.GlassCircleButton
import ai.openox.ox.client.ui.LocalOxColors
import ai.openox.ox.client.ui.OxSpacing
import ai.openox.ox.android.remote.PendingPrompt
import ai.openox.ox.diagnostics.OxLog
import ai.openox.ox.runtime.LocalHost
import ai.openox.ox.runtime.canvas.CanvasWebBridge
import ai.openox.ox.runtime.canvas.HTMLView
import android.annotation.SuppressLint
import android.content.Context
import android.view.ViewGroup
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.compose.animation.animateContentSize
import androidx.compose.animation.core.Spring
import androidx.compose.animation.core.spring
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Close
import androidx.compose.material.icons.outlined.Language
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextDecoration
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.viewinterop.AndroidView
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.delay

/** An HTML file the agent made, rendered inline at its content height and expandable full screen, as iOS InlineCanvasCard. */
@Composable
fun InlineCanvasCard(file: FileRef, onOpenFile: ((FileRef) -> Unit)? = null) {
    val context = LocalContext.current
    val resolver = LocalConversationFileResolver.current
    var phase by remember(file) { mutableStateOf<InlineCanvasSession.Phase>(InlineCanvasSession.Phase.Loading) }
    var session by remember(file) { mutableStateOf<InlineCanvasSession?>(null) }
    var presented by remember { mutableStateOf(false) }
    LaunchedEffect(file, resolver) {
        phase = InlineCanvasSession.Phase.Loading
        phase = try {
            val html = (resolver ?: throw IllegalStateException("No conversation")).read(file).decodeToString()
            OxLog.info("InlineCanvas.loading", "filename" to file.name, "bytes" to html.length)
            val canvas = LocalHost.shared(context)?.let { HTMLView(file.name, it) }
            session = InlineCanvasSession(context, html, canvas, canvas?.script())
            OxLog.info("InlineCanvas.ready", "filename" to file.name)
            InlineCanvasSession.Phase.Ready
        } catch (error: CancellationException) {
            throw error
        } catch (error: Exception) {
            OxLog.error("InlineCanvas.failed", "filename" to file.name, "error" to error.message)
            InlineCanvasSession.Phase.Failed(error.message ?: "Couldn't load HTML")
        }
    }
    DisposableEffect(session) {
        val current = session
        onDispose { current?.close() }
    }
    Column(Modifier.fillMaxWidth()) {
        val loaded = session
        val shape = RoundedCornerShape(18.dp)
        Box(Modifier.fillMaxWidth().clip(shape).testTag("conversation.message.file.${file.name}")) {
            when (val current = phase) {
                InlineCanvasSession.Phase.Ready -> if (loaded != null && !presented) InlineCanvasPage(loaded)
                    else InlineCanvasPlaceholder(stringResource(R.string.canvas_loading), isFailure = false)
                InlineCanvasSession.Phase.Loading -> InlineCanvasPlaceholder(stringResource(R.string.canvas_loading), isFailure = false)
                is InlineCanvasSession.Phase.Failed -> InlineCanvasPlaceholder(current.message, isFailure = true)
            }
        }
        loaded?.canvas?.let { CanvasInteraction(it) }
        val open: (() -> Unit)? = when {
            loaded != null && phase == InlineCanvasSession.Phase.Ready -> ({
                presented = true
                OxLog.info("InlineCanvas.expand", "filename" to file.name)
            })
            onOpenFile != null -> ({ onOpenFile(file) })
            else -> null
        }
        Text(
            file.name,
            style = MaterialTheme.typography.bodyLarge.copy(textDecoration = TextDecoration.Underline),
            maxLines = 1,
            overflow = TextOverflow.MiddleEllipsis,
            modifier = Modifier.heightIn(min = OxSpacing.touch).clickable(enabled = open != null) { open?.invoke() }.padding(vertical = OxSpacing.md)
                .testTag("conversation.canvas.expand.${file.name}"),
        )
    }
    val loaded = session
    if (presented && loaded != null) {
        Dialog(onDismissRequest = {
            presented = false
            OxLog.info("InlineCanvas.restore", "filename" to file.name)
        }, properties = DialogProperties(usePlatformDefaultWidth = false)) {
            Box(Modifier.fillMaxSize().background(LocalOxColors.current.conversationSurface)) {
                Column(Modifier.statusBarsPadding()) {
                    Box(Modifier.padding(OxSpacing.lg)) {
                        GlassCircleButton(Icons.Filled.Close, stringResource(R.string.close), "conversation.canvas.close") { presented = false }
                    }
                    AndroidView(factory = { loaded.attach() }, modifier = Modifier.fillMaxSize().padding(horizontal = OxSpacing.lg))
                }
            }
        }
    }
}

@Composable
private fun CanvasInteraction(canvas: HTMLView) {
    val interaction by canvas.interaction.collectAsState()
    val current = interaction ?: return
    val prompt = when (current) {
        is HTMLView.Interaction.Approval -> PendingPrompt(current.id.toString(), current.request.prompt, current.request.options, allowsCustomAnswer = false, requiresApp = true)
        is HTMLView.Interaction.Choice -> PendingPrompt(current.id.toString(), current.prompt, current.options, allowsCustomAnswer = false, requiresApp = true)
    }
    UserInputRequestCard(prompt, onAnswer = { canvas.resolveInteraction(current.id, it) })
}

@Composable
private fun InlineCanvasPage(session: InlineCanvasSession) {
    var height by remember(session) { mutableStateOf<Int?>(null) }
    LaunchedEffect(session) {
        while (true) {
            session.contentHeight()?.let { measured ->
                if (measured != height) {
                    height = measured
                    OxLog.debug("InlineCanvas.contentHeight", "height" to measured)
                }
            }
            delay(500)
        }
    }
    AndroidView(
        factory = { session.attach() },
        modifier = Modifier.fillMaxWidth()
            .animateContentSize(spring(dampingRatio = Spring.DampingRatioNoBouncy, stiffness = Spring.StiffnessMediumLow))
            .height((height ?: InlineCanvasSession.PLACEHOLDER_HEIGHT).coerceAtMost(InlineCanvasSession.MAXIMUM_HEIGHT).dp),
    )
}

@Composable
private fun InlineCanvasPlaceholder(message: String, isFailure: Boolean) {
    Column(
        Modifier.fillMaxWidth().height(InlineCanvasSession.PLACEHOLDER_HEIGHT.dp).padding(horizontal = OxSpacing.xl),
        horizontalAlignment = Alignment.CenterHorizontally,
        verticalArrangement = Arrangement.spacedBy(OxSpacing.md, Alignment.CenterVertically),
    ) {
        if (isFailure) Icon(Icons.Outlined.Language, null, tint = LocalOxColors.current.muted)
        else CircularProgressIndicator(Modifier.size(20.dp), strokeWidth = 2.dp, color = LocalOxColors.current.muted)
        Text(message, style = MaterialTheme.typography.bodyMedium, color = LocalOxColors.current.muted, textAlign = TextAlign.Center)
    }
}

/** One sandboxed WebView showing an HTML file, moved between the inline card and the expanded view, as iOS InlineCanvasSession. */
private class InlineCanvasSession(context: Context, html: String, val canvas: HTMLView?, script: String?) {
    sealed interface Phase {
        data object Loading : Phase
        data object Ready : Phase
        data class Failed(val message: String) : Phase
    }

    @SuppressLint("SetJavaScriptEnabled")
    private val view = WebView(context.applicationContext).apply {
        settings.javaScriptEnabled = true
        settings.allowFileAccess = false
        settings.allowContentAccess = false
        webViewClient = WebViewClient()
        setBackgroundColor(android.graphics.Color.TRANSPARENT)
        val bridged = canvas != null && script != null && CanvasWebBridge.install(this, canvas, script)
        loadDataWithBaseURL(if (bridged) CanvasWebBridge.DOCUMENT_URL else null, html, "text/html", "utf-8", null)
    }

    fun attach(): WebView {
        (view.parent as? ViewGroup)?.removeView(view)
        return view
    }

    suspend fun contentHeight(): Int? = kotlinx.coroutines.suspendCancellableCoroutine { continuation ->
        view.evaluateJavascript(MEASURE) { value ->
            continuation.resume(value?.toDoubleOrNull()?.toInt()?.takeIf { it > 0 }) { _, _, _ -> }
        }
    }

    fun close() {
        canvas?.close()
        (view.parent as? ViewGroup)?.removeView(view)
        view.destroy()
    }

    companion object {
        const val PLACEHOLDER_HEIGHT = 220
        const val MAXIMUM_HEIGHT = 720
        private const val MEASURE = """(() => { const body = document.body; if (!body) return 0; const rect = body.getBoundingClientRect(); const bottom = parseFloat(getComputedStyle(body).marginBottom) || 0; return Math.ceil(rect.top + window.scrollY + Math.max(rect.height, body.scrollHeight) + bottom); })()"""
    }
}

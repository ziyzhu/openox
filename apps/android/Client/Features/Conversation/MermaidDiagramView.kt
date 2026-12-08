package ai.openox.ox.client.features.conversation

import ai.openox.ox.R
import ai.openox.ox.client.ui.GlassCircleButton
import ai.openox.ox.client.ui.LocalOxColors
import ai.openox.ox.client.ui.OxSpacing
import ai.openox.ox.client.ui.pressable
import ai.openox.ox.diagnostics.LogPrivacy
import ai.openox.ox.diagnostics.OxLog
import ai.openox.ox.runtime.vm.JavaScript
import android.annotation.SuppressLint
import android.content.ClipData
import android.content.Context
import android.webkit.WebView
import androidx.collection.LruCache
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.width
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Check
import androidx.compose.material.icons.filled.Close
import androidx.compose.material.icons.outlined.ContentCopy
import androidx.compose.material3.MaterialTheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.luminance
import androidx.compose.ui.graphics.toArgb
import androidx.compose.ui.platform.ClipEntry
import androidx.compose.ui.platform.LocalClipboard
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp
import androidx.compose.ui.viewinterop.AndroidView
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import kotlin.time.Duration.Companion.seconds
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.doubleOrNull
import kotlinx.serialization.json.put

/** A ```mermaid fence rendered to a diagram with Pele, opening full screen with zoom, falling back to the code block, as iOS MermaidDiagramView. */
@Composable
fun MermaidDiagramView(source: String, accessibilityIdentifier: String, fallback: @Composable () -> Unit) {
    val context = LocalContext.current
    val colors = LocalOxColors.current
    val dark = colors.conversationSurface.luminance() < 0.5f
    val style = MermaidDiagrams.style(colors.conversationSurface, MaterialTheme.colorScheme.onSurface, colors.muted, MaterialTheme.colorScheme.surface, colors.chip, MaterialTheme.colorScheme.primary)
    BoxWithConstraints(Modifier.fillMaxWidth()) {
        val width = maxWidth.value.toInt()
        var diagram by remember(source, width, dark) { mutableStateOf(MermaidDiagrams.cached(source, width, dark)) }
        var zoomed by remember { mutableStateOf(false) }
        LaunchedEffect(source, width, dark) {
            if (diagram == null && width > 0) diagram = MermaidDiagrams.render(context, source, width, dark)
        }
        val rendered = diagram
        if (rendered == null) {
            fallback()
        } else {
            val label = stringResource(R.string.diagram_open)
            Box(Modifier.width(minOf(rendered.width, width.toDouble()).dp).height(rendered.height.dp)) {
                SvgView(rendered.svg, style, zoomable = false, modifier = Modifier.fillMaxSize())
                Box(
                    Modifier.matchParentSize()
                        .pressable({ zoomed = true }, enabled = true)
                        .semantics { contentDescription = label }
                        .testTag("$accessibilityIdentifier.diagram"),
                )
            }
            if (zoomed) {
                Dialog(onDismissRequest = { zoomed = false }, properties = DialogProperties(usePlatformDefaultWidth = false)) {
                    Box(Modifier.fillMaxSize().background(colors.conversationSurface)) {
                        SvgView(rendered.svg, style, zoomable = true, modifier = Modifier.fillMaxSize().statusBarsPadding().padding(top = 64.dp))
                        Box(Modifier.statusBarsPadding().padding(OxSpacing.lg).align(Alignment.TopStart)) {
                            GlassCircleButton(Icons.Filled.Close, stringResource(R.string.close), "conversation.message.diagram.close") { zoomed = false }
                        }
                        Box(Modifier.statusBarsPadding().padding(OxSpacing.lg).align(Alignment.TopEnd)) { MermaidSourceCopyButton(source) }
                    }
                }
            }
        }
    }
}

@Composable
private fun MermaidSourceCopyButton(source: String) {
    val clipboard = LocalClipboard.current
    val scope = rememberCoroutineScope()
    var copied by remember { mutableStateOf(false) }
    LaunchedEffect(copied) {
        if (copied) {
            delay(1_500)
            copied = false
        }
    }
    GlassCircleButton(if (copied) Icons.Filled.Check else Icons.Outlined.ContentCopy, stringResource(R.string.copy_code), "conversation.message.diagram.copy", enabled = !copied) {
        scope.launch { clipboard.setClipEntry(ClipEntry(ClipData.newPlainText("Ox", source))) }
        copied = true
        OxLog.info("MermaidDiagram.copySource", "chars" to source.length)
    }
}

@SuppressLint("SetJavaScriptEnabled")
@Composable
private fun SvgView(svg: String, style: String, zoomable: Boolean, modifier: Modifier) {
    val html = remember(svg, style) {
        "<!doctype html><html><head><meta name=\"viewport\" content=\"width=device-width, initial-scale=1\"><style>body{margin:0}svg{max-width:100%;height:auto}$style</style></head><body>$svg</body></html>"
    }
    AndroidView(
        factory = { context ->
            WebView(context).apply {
                settings.javaScriptEnabled = false
                settings.allowFileAccess = false
                settings.allowContentAccess = false
                settings.builtInZoomControls = zoomable
                settings.displayZoomControls = false
                settings.setSupportZoom(zoomable)
                isVerticalScrollBarEnabled = zoomable
                isHorizontalScrollBarEnabled = zoomable
                setBackgroundColor(android.graphics.Color.TRANSPARENT)
                isClickable = zoomable
                isFocusable = zoomable
                loadDataWithBaseURL(null, html, "text/html", "utf-8", null)
            }
        },
        modifier = modifier,
    )
}

/** Pele renders and caches diagrams on a dedicated QuickJS thread, as iOS MermaidDiagrams and MermaidRenderer. */
private object MermaidDiagrams {
    class Diagram(val svg: String, val width: Double, val height: Double, val type: String)

    private val cache = LruCache<String, Diagram>(64)
    @Volatile private var bundle: String? = null

    fun cached(source: String, width: Int, dark: Boolean): Diagram? = cache["$dark|$width|$source"]

    suspend fun render(context: Context, source: String, maxWidth: Int, dark: Boolean): Diagram? {
        val key = "$dark|$maxWidth|$source"
        cache[key]?.let { return it }
        return try {
            val script = bundle ?: context.assets.open("pele/pele.js").bufferedReader().use { it.readText() }.also {
                bundle = it
                OxLog.info("MermaidRenderer.opened", "bundle" to "pele.js")
            }
            val request = buildJsonObject {
                put("source", source)
                put("maxWidth", maxWidth)
            }
            val output = JavaScript.run("ox-mermaid", 10.seconds, MEMORY_BYTES) { engine ->
                engine.evaluate<Any?>(script, "ox-trusted://pele.js")
                engine.evaluate<String>(
                    """(() => { const r = $request; try { const d = pele.render(r.source, { maxWidth: r.maxWidth, links: false, images: false });
                       return JSON.stringify({ svg: d.svg, width: d.width, height: d.height, type: d.type }); }
                       catch (e) { return JSON.stringify({ error: String(e && e.code || "unknown"), line: String(e && e.line || "unknown") }); } })()""",
                    "ox-trusted://mermaid.js",
                )
            }
            val result = Json.parseToJsonElement(output) as JsonObject
            val error = (result["error"] as? JsonPrimitive)?.contentOrNull
            val svg = (result["svg"] as? JsonPrimitive)?.contentOrNull
            val width = (result["width"] as? JsonPrimitive)?.doubleOrNull ?: 0.0
            val height = (result["height"] as? JsonPrimitive)?.doubleOrNull ?: 0.0
            if (error != null || svg == null || width <= 0 || height <= 0) {
                OxLog.error("MermaidDiagram.render", "state" to "failed", "chars" to source.length, "error" to "code=$error line=${(result["line"] as? JsonPrimitive)?.contentOrNull}")
                return null
            }
            val scale = minOf(1.0, maxWidth / width)
            val diagram = Diagram(svg, width * scale, height * scale, (result["type"] as? JsonPrimitive)?.contentOrNull ?: "unknown")
            cache.put(key, diagram)
            OxLog.info("MermaidDiagram.render", "state" to "ready", "type" to diagram.type, "width" to width.toInt(), "chars" to source.length)
            diagram
        } catch (error: CancellationException) {
            throw error
        } catch (error: Exception) {
            OxLog.error("MermaidDiagram.render", "state" to "failed", "chars" to source.length, "error" to LogPrivacy.text(error.message.orEmpty()))
            null
        }
    }

    fun style(background: Color, foreground: Color, muted: Color, surface: Color, surfaceAlt: Color, accent: Color): String {
        fun hex(color: Color) = String.format("#%06X", color.toArgb() and 0xFFFFFF)
        return "html{background:${hex(background)}}.pele{--pele-bg:${hex(background)};--pele-fg:${hex(foreground)};" +
            "--pele-muted:${hex(muted)};--pele-line:${hex(muted)};--pele-surface:${hex(surface)};--pele-surface-alt:${hex(surfaceAlt)};" +
            "--pele-border:${hex(muted)};--pele-accent:${hex(accent)}}"
    }

    private const val MEMORY_BYTES = 64L * 1024 * 1024
}

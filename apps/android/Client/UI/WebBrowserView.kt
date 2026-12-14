package ai.openox.ox.client.ui

import ai.openox.ox.R
import ai.openox.ox.client.automation.automation
import ai.openox.ox.diagnostics.OxLog
import android.content.MutableContextWrapper
import android.view.ViewGroup
import android.webkit.WebView
import androidx.activity.compose.BackHandler
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.core.tween
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.text.input.TextFieldLineLimits
import androidx.compose.foundation.text.input.TextFieldState
import androidx.compose.foundation.text.input.clearText
import androidx.compose.foundation.text.input.setTextAndPlaceCursorAtEnd
import androidx.compose.foundation.text.input.setTextAndSelectAll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowBackIos
import androidx.compose.material.icons.automirrored.filled.ArrowForwardIos
import androidx.compose.material.icons.filled.Cancel
import androidx.compose.material.icons.filled.Close
import androidx.compose.material.icons.filled.MoreHoriz
import androidx.compose.material.icons.filled.Refresh
import androidx.compose.material.icons.outlined.OpenInBrowser
import androidx.compose.material.icons.outlined.Share
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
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
import androidx.compose.ui.draw.clip
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.focus.onFocusChanged
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardCapitalization
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.viewinterop.AndroidView
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull

object WebBrowserAddress {
    fun url(address: String): String? {
        val value = address.trim()
        if (value.isEmpty() || value.any { it.isWhitespace() }) return null
        val url = (if ("://" in value) value else "https://$value").toHttpUrlOrNull() ?: return null
        return url.takeIf { it.host.isNotEmpty() && it.username.isEmpty() && it.password.isEmpty() }?.toString()
    }

    fun host(url: String?): String? = url?.toHttpUrlOrNull()?.host
}

enum class WebBrowserMode(val accessibilityPrefix: String) {
    Inspection("serviceInspector"),
    Handoff("serviceHandoff");

    val allowsAddressEditing: Boolean get() = this != Handoff
    val allowsSharing: Boolean get() = this == Inspection
}

class WebBrowserNavigation(val goBack: () -> Unit, val goForward: () -> Unit, val reloadOrStop: () -> Unit)

data class WebBrowserPageState(val url: String?, val isLoading: Boolean, val progress: Float, val canGoBack: Boolean, val canGoForward: Boolean)

class WebBrowserMenu(val share: ((String) -> Unit)?, val openExternally: ((String) -> Unit)?)

@Composable
fun WebBrowserView(
    page: WebView,
    pageContext: MutableContextWrapper,
    state: WebBrowserPageState,
    mode: WebBrowserMode,
    fallbackHost: String,
    close: Pair<String, () -> Unit>,
    navigation: WebBrowserNavigation,
    navigate: (String) -> Unit,
    modifier: Modifier = Modifier,
    menu: WebBrowserMenu = WebBrowserMenu(null, null),
    overlay: @Composable () -> Unit = {},
) {
    var editing by remember { mutableStateOf(false) }
    Column(modifier) {
        Box(Modifier.weight(1f).fillMaxWidth()) {
            HostedWebView(page, pageContext, Modifier.fillMaxWidth().fillMaxHeight())
            Box(Modifier.align(Alignment.TopCenter)) { overlay() }
        }
        WebBrowserBar(state, mode, fallbackHost, close, navigation, navigate, menu, editing) { editing = it }
    }
}

@Composable
private fun WebBrowserBar(
    state: WebBrowserPageState,
    mode: WebBrowserMode,
    fallbackHost: String,
    close: Pair<String, () -> Unit>,
    navigation: WebBrowserNavigation,
    navigate: (String) -> Unit,
    menu: WebBrowserMenu,
    editing: Boolean,
    setEditing: (Boolean) -> Unit,
) {
    val focus = LocalFocusManager.current
    val identifier = { control: String -> "${mode.accessibilityPrefix}.$control" }
    BackHandler(enabled = editing) { focus.clearFocus() }
    Row(
        Modifier.fillMaxWidth().padding(start = 20.dp, end = 20.dp, top = OxSpacing.sm, bottom = OxSpacing.sm),
        horizontalArrangement = Arrangement.spacedBy(OxSpacing.sm),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        if (!editing && (state.canGoBack || state.canGoForward)) {
            Row(Modifier.height(48.dp).glass(CircleShape).clip(CircleShape), verticalAlignment = Alignment.CenterVertically) {
                if (state.canGoBack) {
                    BarSymbol(Icons.AutoMirrored.Filled.ArrowBackIos, stringResource(R.string.back), identifier("back"), if (state.canGoForward) 40.dp else 48.dp, onClick = navigation.goBack)
                }
                if (state.canGoForward) {
                    BarSymbol(Icons.AutoMirrored.Filled.ArrowForwardIos, stringResource(R.string.browser_forward), identifier("forward"), if (state.canGoBack) 40.dp else 48.dp, onClick = navigation.goForward)
                }
            }
        }
        WebBrowserAddressBar(state, mode, fallbackHost, navigation, navigate, editing, setEditing, Modifier.weight(1f), identifier)
        if (editing) {
            GlassCircleButton(Icons.Filled.Close, stringResource(R.string.cancel), identifier("cancelEditing"), Modifier.size(48.dp)) { focus.clearFocus() }
        } else {
            WebBrowserMoreMenu(state.url, mode, close, menu, identifier)
        }
    }
}

@Composable
private fun WebBrowserAddressBar(
    state: WebBrowserPageState,
    mode: WebBrowserMode,
    fallbackHost: String,
    navigation: WebBrowserNavigation,
    navigate: (String) -> Unit,
    editing: Boolean,
    setEditing: (Boolean) -> Unit,
    modifier: Modifier,
    identifier: (String) -> String,
) {
    val colors = LocalOxColors.current
    val focus = LocalFocusManager.current
    val label = stringResource(R.string.browser_website_address)
    val host = WebBrowserAddress.host(state.url) ?: fallbackHost
    val field = remember { TextFieldState() }
    val focusRequester = remember { FocusRequester() }
    LaunchedEffect(editing, state.url) {
        if (editing) field.setTextAndSelectAll(state.url.orEmpty()) else field.setTextAndPlaceCursorAtEnd(host)
    }
    Box(modifier.height(48.dp).glass(CircleShape).clip(CircleShape)) {
        Row(Modifier.fillMaxWidth().fillMaxHeight().padding(start = if (editing) OxSpacing.lg else OxSpacing.xs, end = OxSpacing.xs), verticalAlignment = Alignment.CenterVertically) {
            if (!editing) Spacer(Modifier.width(40.dp))
            Box(Modifier.weight(1f), contentAlignment = if (editing) Alignment.CenterStart else Alignment.Center) {
                BasicTextField(
                    state = field,
                    lineLimits = TextFieldLineLimits.SingleLine,
                    readOnly = !mode.allowsAddressEditing,
                    textStyle = MaterialTheme.typography.bodyLarge.copy(color = if (editing) MaterialTheme.colorScheme.onSurface else Color.Transparent),
                    cursorBrush = SolidColor(MaterialTheme.colorScheme.primary),
                    keyboardOptions = KeyboardOptions(capitalization = KeyboardCapitalization.None, autoCorrectEnabled = false, keyboardType = KeyboardType.Uri, imeAction = ImeAction.Go),
                    onKeyboardAction = {
                        val url = WebBrowserAddress.url(field.text.toString())
                        if (url == null) {
                            OxLog.warning("WebBrowser.address rejected", "mode" to mode.accessibilityPrefix, "reason" to "invalid")
                        } else {
                            OxLog.info("WebBrowser.address navigate", "mode" to mode.accessibilityPrefix, "host" to WebBrowserAddress.host(url))
                            focus.clearFocus()
                            navigate(url)
                        }
                    },
                    modifier = Modifier.fillMaxWidth().focusRequester(focusRequester)
                        .onFocusChanged { setEditing(it.isFocused) }
                        .semantics { contentDescription = label }
                        .testTag(identifier("address")),
                )
                if (!editing) {
                    Text(
                        host.ifEmpty { label },
                        style = MaterialTheme.typography.bodyLarge,
                        color = if (host.isEmpty()) colors.muted else MaterialTheme.colorScheme.onSurface,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                        modifier = Modifier.fillMaxWidth().clickable(enabled = mode.allowsAddressEditing) { focusRequester.requestFocus() }
                            .padding(vertical = OxSpacing.md).testTag("browser.host"),
                        textAlign = TextAlign.Center,
                    )
                }
            }
            when {
                editing && field.text.isNotEmpty() -> BarSymbol(Icons.Filled.Cancel, stringResource(R.string.browser_clear_address), identifier("clearAddress"), 40.dp, iconSize = 18.dp, tint = colors.muted) { field.clearText() }
                editing -> Spacer(Modifier.width(40.dp))
                else -> BarSymbol(
                    if (state.isLoading) Icons.Filled.Close else Icons.Filled.Refresh,
                    stringResource(if (state.isLoading) R.string.composer_stop else R.string.service_reload),
                    identifier("reloadOrStop"), 40.dp, enabled = state.url != null, onClick = navigation.reloadOrStop,
                )
            }
        }
        WebBrowserProgress(state, Modifier.align(Alignment.BottomStart))
    }
}

@Composable
private fun WebBrowserProgress(state: WebBrowserPageState, modifier: Modifier) {
    val progress by animateFloatAsState(if (state.isLoading) maxOf(0.05f, state.progress) else 1f, tween(if (state.isLoading) 150 else 200), label = "browserProgress")
    AnimatedVisibility(state.isLoading, modifier, enter = fadeIn(), exit = fadeOut(tween(200, delayMillis = 200))) {
        Box(Modifier.fillMaxWidth(progress).height(2.dp).background(MaterialTheme.colorScheme.primary).testTag("browser.progress"))
    }
}

@Composable
private fun WebBrowserMoreMenu(url: String?, mode: WebBrowserMode, close: Pair<String, () -> Unit>, menu: WebBrowserMenu, identifier: (String) -> String) {
    var expanded by remember { mutableStateOf(false) }
    val shareURL = url?.takeIf { mode.allowsSharing }
    Box {
        GlassCircleButton(Icons.Filled.MoreHoriz, stringResource(R.string.more), identifier("more"), Modifier.size(48.dp)) { expanded = true }
        DropdownMenu(expanded = expanded, onDismissRequest = { expanded = false }, shape = MaterialTheme.shapes.large, modifier = Modifier.automation()) {
            if (shareURL != null) {
                menu.share?.let { share ->
                    DropdownMenuItem(text = { Text(stringResource(R.string.share)) }, leadingIcon = { Icon(Icons.Outlined.Share, null) },
                        onClick = { expanded = false; share(shareURL) }, modifier = Modifier.testTag(identifier("share")))
                }
                menu.openExternally?.let { open ->
                    DropdownMenuItem(text = { Text(stringResource(R.string.browser_open_externally)) }, leadingIcon = { Icon(Icons.Outlined.OpenInBrowser, null) },
                        onClick = { expanded = false; open(shareURL) }, modifier = Modifier.testTag(identifier("openInSafari")))
                }
                HorizontalDivider()
            }
            DropdownMenuItem(text = { Text(stringResource(R.string.close)) }, leadingIcon = { Icon(Icons.Filled.Close, null) },
                onClick = { expanded = false; close.second() }, modifier = Modifier.testTag(close.first))
        }
    }
}

@Composable
private fun BarSymbol(
    icon: ImageVector,
    contentDescription: String,
    tag: String,
    width: Dp,
    iconSize: Dp = 20.dp,
    enabled: Boolean = true,
    tint: Color = MaterialTheme.colorScheme.onSurface,
    onClick: () -> Unit,
) {
    Box(
        Modifier.size(width, 48.dp).clickable(enabled = enabled, onClick = onClick).semantics { this.contentDescription = contentDescription }.testTag(tag),
        contentAlignment = Alignment.Center,
    ) {
        Icon(icon, null, tint = if (enabled) tint else tint.copy(alpha = 0.38f), modifier = Modifier.size(iconSize))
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

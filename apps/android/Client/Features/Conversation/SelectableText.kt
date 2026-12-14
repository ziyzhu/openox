package ai.openox.ox.client.features.conversation

import ai.openox.ox.client.ui.LocalOxColors
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.remember
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.luminance
import androidx.compose.ui.platform.LocalUriHandler
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.unit.sp

/** Read-only text the user can select and copy, with links routed through the conversation, as iOS SelectableText. */
@Composable
fun SelectableText(text: AnnotatedString, modifier: Modifier = Modifier, style: TextStyle = MaterialTheme.typography.bodyLarge, softWrap: Boolean = true) {
    CompositionLocalProvider(LocalUriHandler provides rememberConversationUriHandler()) {
        SelectionContainer(modifier) {
            Text(text, style = style, softWrap = softWrap)
        }
    }
}

/** Selectable source code colored by [SyntaxHighlighter], as iOS SelectableText(code:language:). */
@Composable
fun SelectableText(code: String, language: String?, modifier: Modifier = Modifier) {
    val base = MaterialTheme.colorScheme.onSurface
    val dark = LocalOxColors.current.conversationSurface.luminance() < 0.5f
    val highlighted = remember(code, language, dark, base) { SyntaxHighlighter.highlight(code, language, dark, base) }
    SelectableText(highlighted, modifier, style = SelectableText.codeStyle, softWrap = false)
}

object SelectableText {
    val codeStyle = TextStyle(fontFamily = FontFamily.Monospace, fontSize = 13.sp, lineHeight = 18.sp)
}

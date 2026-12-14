package ai.openox.ox.client.features.conversation

import androidx.collection.LruCache
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.buildAnnotatedString

/** Regex syntax colors for code fences, as iOS SyntaxHighlighter. */
object SyntaxHighlighter {
    private class Rule(val pattern: Regex, val light: Long, val dark: Long)

    private val cache = LruCache<String, AnnotatedString>(256)

    fun highlight(source: String, language: String?, dark: Boolean, base: Color): AnnotatedString {
        val key = "${if (dark) 1 else 0}|${base.value}|${language.orEmpty()}\u0001$source"
        cache[key]?.let { return it }
        val spans = mutableListOf<AnnotatedString.Range<SpanStyle>>()
        applyRules(source, language) { range, rule ->
            spans += AnnotatedString.Range(SpanStyle(color = Color(if (dark) rule.dark else rule.light)), range.first, range.last + 1)
        }
        val result = buildAnnotatedString {
            pushStyle(SpanStyle(color = base))
            append(source)
            pop()
            spans.forEach { addStyle(it.item, it.start, it.end) }
        }
        cache.put(key, result)
        return result
    }

    private fun applyRules(source: String, language: String?, apply: (IntRange, Rule) -> Unit) {
        val rules = rules(language?.lowercase())
        if (rules.isEmpty()) return
        val claimed = BooleanArray(source.length)
        rules.forEach { rule ->
            rule.pattern.findAll(source).forEach { match ->
                val range = match.groups[1]?.range ?: match.range
                if (range.isEmpty() || range.any { claimed[it] }) return@forEach
                range.forEach { claimed[it] = true }
                apply(range, rule)
            }
        }
    }

    private const val COMMENT_LIGHT = 0xFF5D6C79
    private const val COMMENT_DARK = 0xFF6C7986
    private const val STRING_LIGHT = 0xFFC41A16
    private const val STRING_DARK = 0xFFFC6A5D
    private const val KEYWORD_LIGHT = 0xFF9B2393
    private const val KEYWORD_DARK = 0xFFFC5FA3
    private const val NUMBER_LIGHT = 0xFF1C00CF
    private const val NUMBER_DARK = 0xFFD0BF69
    private const val KEY_LIGHT = 0xFF326D74
    private const val KEY_DARK = 0xFF67B7A4

    private fun comment(pattern: String) = Rule(Regex(pattern), COMMENT_LIGHT, COMMENT_DARK)
    private fun string(pattern: String) = Rule(Regex(pattern), STRING_LIGHT, STRING_DARK)
    private fun keyword(pattern: String) = Rule(Regex(pattern), KEYWORD_LIGHT, KEYWORD_DARK)
    private fun number(pattern: String) = Rule(Regex(pattern), NUMBER_LIGHT, NUMBER_DARK)

    private val diff = listOf(
        comment("""(?m)^(?:\+\+\+|---|@@)[^\n]*"""),
        Rule(Regex("""(?m)^\+[^\n]*"""), 0xFF327F38, 0xFF78C982),
        Rule(Regex("""(?m)^-[^\n]*"""), 0xFFC74455, 0xFFF08090),
    )
    private val json = listOf(
        Rule(Regex(""""(?:[^"\\]|\\.)*"(?=\s*:)"""), KEY_LIGHT, KEY_DARK),
        string(""""(?:[^"\\]|\\.)*""""),
        number("""\b-?\d+(?:\.\d+)?\b"""),
        keyword("""\b(?:true|false|null)\b"""),
    )
    private val python = listOf(
        comment("""#[^\n]*"""),
        string(""""(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'"""),
        string("""f"(?:[^"\\]|\\.)*"|f'(?:[^'\\]|\\.)*'"""),
        keyword("""\b(?:def|class|import|from|return|if|elif|else|for|while|in|not|and|or|is|None|True|False|with|as|try|except|finally|raise|lambda|yield|pass|break|continue|global|nonlocal)\b"""),
        number("""\b\d+(?:\.\d+)?\b"""),
    )
    private val shell = listOf(
        comment("""#[^\n]*"""),
        string(""""(?:[^"\\]|\\.)*"|'[^']*'"""),
        keyword("""\b(?:if|then|else|elif|fi|for|in|do|done|while|case|esac|function|return|export|local|cd|echo)\b"""),
        number("""\$\{?[A-Za-z_][A-Za-z0-9_]*\}?"""),
    )
    private val swift = listOf(
        comment("""//[^\n]*"""),
        string(""""(?:[^"\\]|\\.)*""""),
        keyword("""\b(?:let|var|func|struct|class|enum|protocol|extension|if|else|guard|for|in|while|return|import|private|public|internal|static|self|init|nil|true|false|throws|try|catch|async|await)\b"""),
        number("""\b\d+(?:\.\d+)?\b"""),
    )
    private val javascript = listOf(
        comment("""//[^\n]*"""),
        comment("""/\*[\s\S]*?\*/"""),
        string(""""(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|`(?:[^`\\]|\\.)*`"""),
        keyword("""\b(?:const|let|var|function|return|if|else|for|while|switch|case|break|continue|new|class|extends|import|from|export|default|async|await|try|catch|finally|throw|typeof|instanceof|null|undefined|true|false|this)\b"""),
        number("""\b\d+(?:\.\d+)?\b"""),
    )

    private fun rules(language: String?): List<Rule> = when (language) {
        "diff", "patch" -> diff
        "json" -> json
        "python", "py" -> python
        "bash", "sh", "shell", "zsh" -> shell
        "swift" -> swift
        "javascript", "js", "typescript", "ts", "tsx", "jsx" -> javascript
        else -> emptyList()
    }
}

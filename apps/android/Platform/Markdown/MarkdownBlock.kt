package ai.openox.ox.platform.markdown

enum class MarkdownListKind { Bullets, Ordered }

data class MarkdownListItem(val text: String, val children: List<MarkdownList>)

data class MarkdownList(val kind: MarkdownListKind, val start: Int, val items: List<MarkdownListItem>)

/** Ox's block-level Markdown model, as iOS MarkdownBlock: the transcript renders and logs these blocks. */
sealed interface MarkdownBlock {
    data class Paragraph(val text: String) : MarkdownBlock
    data class Heading(val level: Int, val text: String) : MarkdownBlock
    data class Lists(val lists: List<MarkdownList>) : MarkdownBlock
    data class Code(val language: String?, val body: String) : MarkdownBlock
    data class Quote(val text: String) : MarkdownBlock
    data class Table(val header: List<String>, val rows: List<List<String>>) : MarkdownBlock
    data object Rule : MarkdownBlock
    data class Embed(val alt: String, val path: String) : MarkdownBlock

    val logShape: String get() = when (this) {
        is Paragraph -> "paragraph(chars:${text.length})"
        is Heading -> "heading(level:$level,chars:${text.length})"
        is Lists -> "lists(groups:${lists.size},items:${lists.itemCount},chars:${lists.characterCount})"
        is Code -> "code(language:${language ?: "none"},chars:${body.length})"
        is Quote -> "quote(chars:${text.length})"
        is Table -> "table(columns:${header.size},rows:${rows.size})"
        Rule -> "rule"
        is Embed -> "embed"
    }

    companion object {
        fun parse(source: String): List<MarkdownBlock> {
            val out = mutableListOf<MarkdownBlock>()
            val lines = source.replace("\r\n", "\n").split("\n")
            var i = 0
            while (i < lines.size) {
                val line = lines[i]
                val trimmed = line.trim(' ', '\t')
                if (trimmed.isEmpty()) { i++; continue }
                if (trimmed.startsWith("```")) {
                    val language = trimmed.drop(3).trim().ifEmpty { null }
                    val body = mutableListOf<String>()
                    i++
                    while (i < lines.size && !lines[i].trim(' ', '\t').startsWith("```")) body += lines[i++]
                    if (i < lines.size) i++
                    out += Code(language, body.joinToString("\n"))
                    continue
                }
                val embedded = embed(trimmed)
                if (embedded != null) { out += embedded; i++; continue }
                if (trimmed == "---" || trimmed == "***" || trimmed == "___") { out += Rule; i++; continue }
                if (trimmed.startsWith("#")) {
                    val level = trimmed.takeWhile { it == '#' }.length
                    if (level <= 6 && trimmed.length > level && trimmed[level] == ' ') {
                        out += Heading(level, trimmed.drop(level + 1))
                        i++
                        continue
                    }
                }
                if (trimmed.startsWith("> ")) {
                    val quoted = mutableListOf(trimmed.drop(2))
                    i++
                    while (i < lines.size && lines[i].trim(' ', '\t').startsWith("> ")) quoted += lines[i++].trim(' ', '\t').drop(2)
                    out += Quote(quoted.joinToString(" "))
                    continue
                }
                if (listLine(line) != null) {
                    val listLines = mutableListOf<ListLine>()
                    while (i < lines.size) listLines += listLine(lines[i])?.also { i++ } ?: break
                    val index = intArrayOf(0)
                    out += Lists(parseLists(listLines, index, listLines[0].indentation))
                    continue
                }
                if (isTableStart(i, lines)) {
                    val header = splitRow(trimmed)
                    i += 2
                    val rows = mutableListOf<List<String>>()
                    while (i < lines.size) {
                        val t = lines[i].trim(' ', '\t')
                        if (t.isEmpty() || '|' !in t) break
                        rows += normalizeRow(splitRow(t), header.size)
                        i++
                    }
                    out += Table(header, rows)
                    continue
                }
                val paragraph = mutableListOf(trimmed)
                i++
                while (i < lines.size) {
                    val t = lines[i].trim(' ', '\t')
                    if (t.isEmpty() || t.startsWith("#") || t.startsWith("```") || t.startsWith("> ") || isBullet(t) || isOrdered(t) || t == "---" || isTableStart(i, lines)) break
                    paragraph += t
                    i++
                }
                out += Paragraph(paragraph.joinToString(" "))
            }
            return out
        }

        private val EMBED = Regex("""!\[([^\]]*)]\(<?([^)>]+)>?\)""")

        fun embed(line: String): MarkdownBlock? {
            val match = EMBED.matchEntire(line) ?: return null
            val path = match.groupValues[2].trim(' ')
            if (':' in path) {
                val uri = runCatching { java.net.URI(path) }.getOrNull() ?: return null
                if (uri.scheme != "https" || uri.host.isNullOrEmpty() || uri.userInfo != null) return null
                return Embed(match.groupValues[1], path)
            }
            return Embed(match.groupValues[1], runCatching { java.net.URLDecoder.decode(path.replace("+", "%2B"), "UTF-8") }.getOrDefault(path))
        }

        private fun isTableStart(i: Int, lines: List<String>): Boolean {
            if (i + 1 >= lines.size) return false
            return '|' in lines[i].trim(' ', '\t') && isTableSeparator(lines[i + 1].trim(' ', '\t'))
        }

        fun isTableSeparator(s: String): Boolean {
            if ('|' !in s || '-' !in s) return false
            val cells = splitRow(s)
            return cells.isNotEmpty() && cells.all { cell -> cell.isNotEmpty() && cell.all { it == '-' || it == ':' } }
        }

        private fun splitRow(s: String): List<String> {
            var t = s.trim(' ', '\t')
            if (t.startsWith("|")) t = t.drop(1)
            if (t.endsWith("|")) t = t.dropLast(1)
            return t.split("|").map { it.trim(' ', '\t') }
        }

        private fun normalizeRow(cells: List<String>, width: Int): List<String> =
            if (cells.size >= width) cells.take(width) else cells + List(width - cells.size) { "" }

        private val EMPHASIS_WRAPS = listOf("**", "__", "*", "_")

        private class ListLine(val indentation: Int, val kind: MarkdownListKind, val number: Int, val body: String)

        private fun listLine(line: String): ListLine? {
            val indentation = line.takeWhile { it == ' ' || it == '\t' }.sumOf { if (it == '\t') 4 else 1 }
            val trimmed = line.trim(' ', '\t')
            bulletBody(trimmed)?.let { return ListLine(indentation, MarkdownListKind.Bullets, 1, it) }
            ordered(trimmed)?.let { (number, body) -> return ListLine(indentation, MarkdownListKind.Ordered, number, body) }
            return null
        }

        private fun parseLists(lines: List<ListLine>, index: IntArray, indentation: Int): List<MarkdownList> {
            val lists = mutableListOf<MarkdownList>()
            while (index[0] < lines.size && lines[index[0]].indentation == indentation) {
                val kind = lines[index[0]].kind
                val start = lines[index[0]].number
                val items = mutableListOf<MarkdownListItem>()
                while (index[0] < lines.size && lines[index[0]].indentation == indentation && lines[index[0]].kind == kind) {
                    val line = lines[index[0]++]
                    val children = mutableListOf<MarkdownList>()
                    while (index[0] < lines.size && lines[index[0]].indentation > indentation) children += parseLists(lines, index, lines[index[0]].indentation)
                    items += MarkdownListItem(line.body, children)
                }
                lists += MarkdownList(kind, start, items)
            }
            return lists
        }

        private fun isBullet(s: String) = bulletBody(s) != null

        private fun bulletBody(s: String): String? = plainBulletBody(s) ?: EMPHASIS_WRAPS.firstNotNullOfOrNull { wrappedBulletBody(s, it) }

        private fun plainBulletBody(s: String): String? {
            if (s.firstOrNull() !in setOf('-', '*', '+') || s.getOrNull(1) != ' ') return null
            return s.drop(2)
        }

        private fun wrappedBulletBody(s: String, wrap: String): String? {
            if (!s.startsWith(wrap)) return null
            val t = s.drop(wrap.length)
            if (t.firstOrNull() !in setOf('-', '*', '+')) return null
            val rest = t.drop(1)
            if (!rest.startsWith(wrap) || rest.getOrNull(wrap.length) != ' ') return null
            return rest.drop(wrap.length + 1)
        }

        private fun isOrdered(s: String) = ordered(s) != null

        private fun ordered(s: String): Pair<Int, String>? {
            val wrap = EMPHASIS_WRAPS.firstOrNull { s.startsWith(it) }.orEmpty()
            var t = s.drop(wrap.length)
            val digits = t.takeWhile { it in '0'..'9' }
            if (digits.length !in 1..9) return null
            t = t.drop(digits.length)
            if (t.firstOrNull() != '.') return null
            t = t.drop(1)
            if (!t.startsWith(wrap)) return null
            t = t.drop(wrap.length)
            if (t.firstOrNull() != ' ') return null
            return digits.toInt() to t.drop(1)
        }

        /** Plain text for notifications and previews, as iOS MarkdownBlock.plainText. */
        fun plainText(source: String): String = parse(source).flatMap { it.plainLines() }.joinToString("\n")

        private fun MarkdownBlock.plainLines(): List<String> = when (this) {
            is Paragraph -> listOf(plainInline(text))
            is Heading -> listOf(plainInline(text))
            is Quote -> listOf(plainInline(text))
            is Lists -> lists.flatMap(::plainLines)
            is Code -> if (body.isEmpty()) emptyList() else listOf(body)
            is Table -> (listOf(header) + rows).map { row -> row.joinToString(", ", transform = ::plainInline) }
            Rule -> emptyList()
            is Embed -> if (alt.isEmpty()) emptyList() else listOf(plainInline(alt))
        }

        private fun plainLines(list: MarkdownList): List<String> = list.items.flatMapIndexed { index, item ->
            val marker = if (list.kind == MarkdownListKind.Ordered) "${list.start + index}. " else ""
            listOf(marker + plainInline(item.text)) + item.children.flatMap(::plainLines)
        }

        private val INLINE = listOf(
            Regex("""!?\[([^\]]*)]\([^)]*\)""") to "$1",
            Regex("""`([^`]*)`""") to "$1",
            Regex("""(\*\*|__)(.+?)\1""") to "$2",
            Regex("""(?<![\w*])([*_])(?!\s)(.+?)(?<!\s)\1(?![\w*])""") to "$2",
            Regex("""~~(.+?)~~""") to "$1",
        )

        private fun plainInline(text: String): String = INLINE.fold(text) { value, (pattern, replacement) -> pattern.replace(value, replacement) }
    }
}

val List<MarkdownList>.itemCount: Int get() = sumOf { list -> list.items.sumOf { 1 + it.children.itemCount } }

val List<MarkdownList>.characterCount: Int get() = sumOf { list -> list.items.sumOf { it.text.length + it.children.characterCount } }

val List<MarkdownList>.utf8Count: Int get() = sumOf { list -> list.items.sumOf { it.text.toByteArray().size + it.children.utf8Count } }

package ai.openox.ox.platform.models

/** A unified diff split into lines, files and hunks with line numbers, as iOS DiffDocument. Ranges are UTF-16 offsets. */
class DiffDocument(source: String) {
    enum class Kind { Context, Addition, Deletion, Metadata, Hunk }

    data class Line(val kind: Kind, val range: IntRange, val oldNumber: Int?, val newNumber: Int?)

    data class CodeLine(val text: String, val kind: Kind, val oldNumber: Int?, val newNumber: Int?)

    data class Hunk(val id: Int, val lines: MutableList<CodeLine> = mutableListOf())

    class File(val id: Int, var oldPath: String? = null, var newPath: String? = null) {
        enum class Change { Modified, Added, Deleted, Renamed, Binary }

        var change: Change = Change.Modified
        val hunks: MutableList<Hunk> = mutableListOf()
        val path: String? get() = newPath ?: oldPath
        val additions: Int get() = hunks.sumOf { hunk -> hunk.lines.count { it.kind == Kind.Addition } }
        val deletions: Int get() = hunks.sumOf { hunk -> hunk.lines.count { it.kind == Kind.Deletion } }
    }

    private class Cursor(var oldNumber: Int, var newNumber: Int, var oldRemaining: Int, var newRemaining: Int) {
        fun consume(kind: Kind): Pair<Int?, Int?>? = when {
            kind == Kind.Addition && newRemaining > 0 -> (null to newNumber).also { newNumber += 1; newRemaining -= 1 }
            kind == Kind.Deletion && oldRemaining > 0 -> (oldNumber to null).also { oldNumber += 1; oldRemaining -= 1 }
            kind == Kind.Context && oldRemaining > 0 && newRemaining > 0 ->
                (oldNumber to newNumber).also { oldNumber += 1; newNumber += 1; oldRemaining -= 1; newRemaining -= 1 }
            else -> null
        }

        companion object {
            private val HEADER = Regex("""^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@""")

            fun of(text: String): Cursor? {
                val match = HEADER.find(text) ?: return null
                val old = match.groupValues[1].toIntOrNull() ?: return null
                val new = match.groupValues[3].toIntOrNull() ?: return null
                val oldCount = match.groupValues[2].ifEmpty { "1" }.toIntOrNull() ?: return null
                val newCount = match.groupValues[4].ifEmpty { "1" }.toIntOrNull() ?: return null
                if (old > Int.MAX_VALUE - oldCount || new > Int.MAX_VALUE - newCount) return null
                return Cursor(old, new, oldCount, newCount)
            }
        }
    }

    private enum class Phase { Headers, OldHeader, NewHeader, Content }

    private class FileBuilder(val file: File, var phase: Phase = Phase.Headers)

    val lines: List<Line>
    val files: List<File>
    val codeLines: List<CodeLine>

    init {
        var offset = 0
        var hunk: Cursor? = null
        lines = source.split("\n").map { text ->
            val range = offset until offset + text.length
            offset += text.length + 1
            var numbers: Pair<Int?, Int?> = null to null
            val kind = when {
                text.startsWith("@@") -> Kind.Hunk.also { hunk = Cursor.of(text) }
                text.startsWith("\\") -> Kind.Metadata
                else -> {
                    val candidate = if (text.startsWith("+")) Kind.Addition else if (text.startsWith("-")) Kind.Deletion else Kind.Context
                    val consumed = hunk?.consume(candidate)
                    if (consumed != null && (text.firstOrNull() == ' ' || candidate != Kind.Context)) {
                        numbers = consumed
                        candidate
                    } else {
                        hunk = null
                        if (isMetadata(text)) Kind.Metadata else candidate
                    }
                }
            }
            Line(kind, range, numbers.first, numbers.second)
        }
        codeLines = lines.mapNotNull { codeLine(it, source.substring(it.range)) }
        files = parseFiles(lines, source)
    }

    companion object {
        fun supports(language: String?): Boolean = language?.trim()?.lowercase() in setOf("diff", "patch")

        private val METADATA = listOf(
            "diff ", "index ", "--- ", "+++ ", "new file mode ", "deleted file mode ", "old mode ", "new mode ", "similarity index ",
            "dissimilarity index ", "rename from ", "rename to ", "copy from ", "copy to ", "Binary files ", "GIT binary patch", "literal ", "delta ",
        )

        private fun isMetadata(text: String) = METADATA.any(text::startsWith)

        private fun codeLine(line: Line, text: String): CodeLine? {
            if (line.kind != Kind.Context && line.kind != Kind.Addition && line.kind != Kind.Deletion) return null
            val content = if (text.firstOrNull() == ' ' || line.kind != Kind.Context) text.drop(1) else text
            return CodeLine(content, line.kind, line.oldNumber, line.newNumber)
        }

        private fun parseFiles(lines: List<Line>, source: String): List<File> {
            val files = mutableListOf<File>()
            var builder: FileBuilder? = null
            for (line in lines) {
                val text = source.substring(line.range)
                when {
                    text.startsWith("diff --git ") -> {
                        builder?.let { files += it.file }
                        val paths = text.drop(11)
                        val boundary = paths.indexOf(" b/").takeIf { it >= 0 } ?: paths.indexOf(" \"b/").takeIf { it >= 0 }
                        builder = FileBuilder(File(
                            line.range.first,
                            path(boundary?.let { paths.substring(0, it) } ?: paths),
                            boundary?.let { path(paths.substring(it + 1)) },
                        ))
                    }
                    line.kind == Kind.Metadata && text.startsWith("--- ") -> {
                        if (builder?.phase != Phase.Headers) {
                            builder?.let { files += it.file }
                            builder = FileBuilder(File(line.range.first))
                        }
                        builder.file.oldPath = path(text.drop(4))
                        if (builder.file.oldPath == null) builder.file.change = File.Change.Added
                        builder.phase = Phase.OldHeader
                    }
                    line.kind == Kind.Metadata && text.startsWith("+++ ") -> {
                        val current = builder ?: FileBuilder(File(line.range.first)).also { builder = it }
                        current.file.newPath = path(text.drop(4))
                        if (current.file.newPath == null) current.file.change = File.Change.Deleted
                        current.phase = Phase.NewHeader
                    }
                    text.startsWith("rename from ") -> builder?.file?.apply { oldPath = path(text.drop(12), stripPrefix = false); change = File.Change.Renamed }
                    text.startsWith("rename to ") -> builder?.file?.apply { newPath = path(text.drop(10), stripPrefix = false); change = File.Change.Renamed }
                    text.startsWith("new file mode ") -> builder?.file?.change = File.Change.Added
                    text.startsWith("deleted file mode ") -> builder?.file?.change = File.Change.Deleted
                    text.startsWith("Binary files ") || text == "GIT binary patch" -> builder?.file?.change = File.Change.Binary
                    line.kind == Kind.Hunk -> builder?.let {
                        it.file.hunks += Hunk(line.range.first)
                        it.phase = Phase.Content
                    }
                    else -> {
                        val current = builder ?: continue
                        val content = codeLine(line, text) ?: continue
                        if (text.isEmpty() || current.file.change == File.Change.Binary) continue
                        if (current.file.hunks.isEmpty()) current.file.hunks += Hunk(line.range.first)
                        current.file.hunks.last().lines += content
                        current.phase = Phase.Content
                    }
                }
            }
            builder?.let { files += it.file }
            return files
        }

        private fun path(raw: String, stripPrefix: Boolean = true): String? {
            val value = raw.split('\t', limit = 2)[0].trim('\n', '\r')
            val decoded = unquote(value)
            if (decoded == "/dev/null" || decoded.isEmpty()) return null
            return if (stripPrefix && (decoded.startsWith("a/") || decoded.startsWith("b/"))) decoded.drop(2) else decoded
        }

        private fun unquote(value: String): String {
            if (value.length < 2 || !value.startsWith("\"") || !value.endsWith("\"")) return value
            val input = value.substring(1, value.length - 1).toByteArray()
            val output = java.io.ByteArrayOutputStream()
            val escapes = mapOf('a' to 7, 'b' to 8, 't' to 9, 'n' to 10, 'v' to 11, 'f' to 12, 'r' to 13)
            var index = 0
            while (index < input.size) {
                val byte = input[index++]
                if (byte != '\\'.code.toByte() || index >= input.size) {
                    output.write(byte.toInt())
                    continue
                }
                if (input[index] in '0'.code.toByte()..'7'.code.toByte()) {
                    var octal = 0
                    var digits = 0
                    while (index < input.size && digits < 3 && input[index] in '0'.code.toByte()..'7'.code.toByte()) {
                        octal = octal * 8 + (input[index] - '0'.code.toByte())
                        index++
                        digits++
                    }
                    if (octal > 255) return value
                    output.write(octal)
                } else {
                    val escaped = input[index].toInt().toChar()
                    output.write(escapes[escaped] ?: input[index].toInt())
                    index++
                }
            }
            return output.toString(Charsets.UTF_8.name())
        }
    }
}

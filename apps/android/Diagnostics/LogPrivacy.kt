package ai.openox.ox.diagnostics

import java.net.URI

object LogPrivacy {
    private val replacements = listOf(
        Regex("(?i)\\bBearer\\s+[A-Za-z0-9._~+/=-]+") to "Bearer <redacted>",
        Regex("""(?i)(["']?\b(?:authorization|cookie|set-cookie|(?:access|refresh|id|session)[_-]?token|token|api[_-]?key|client[_-]?secret|password|secret)["']?\s*[:=]\s*)(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\r\n,}]+)""") to "$1<redacted>",
        Regex("""\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b""") to "<redacted>",
        Regex("\\bsk-[A-Za-z0-9_-]{12,}") to "sk-<redacted>",
        Regex("\\b(?:gh[pousr]_[A-Za-z0-9]{12,}|github_pat_[A-Za-z0-9_]{12,})") to "github_<redacted>",
        Regex("\\bAIza[A-Za-z0-9_-]{12,}") to "AIza<redacted>",
    )
    private val link = Regex("""\b(?:https?|wss?)://[^\s"'<>]+""")

    fun url(raw: String): String {
        val uri = runCatching { URI(raw) }.getOrNull()
            ?: return bounded(redactPath(raw.takeWhile { it != '?' && it != '#' }), 240)
        val authority = listOfNotNull(uri.scheme?.let { "$it://" }, uri.host).joinToString("")
        val port = if (uri.port >= 0) ":${uri.port}" else ""
        val path = redactPath(uri.rawPath.orEmpty())
        val query = uri.rawQuery?.split('&')?.map { redactSegment(it.substringBefore('=')) }?.toSortedSet()?.joinToString(",")
            ?.takeIf { it.isNotEmpty() }?.let { "?keys=$it" }.orEmpty()
        return "$authority$port$path$query".ifEmpty { "?" }.let { bounded(it, 240) }
    }

    fun text(raw: String, limit: Int = 512): String {
        val linked = link.replace(raw) { url(it.value) }
        return bounded(replacements.fold(linked) { value, (pattern, replacement) -> pattern.replace(value, replacement) }, limit)
    }

    private fun bounded(value: String, limit: Int) = if (value.length > limit) "${value.take(limit)}… chars=${value.length}" else value

    private fun redactPath(value: String) = value.split('/').joinToString("/") { redactSegment(it) }

    private fun redactSegment(value: String) = if (value.length > 32) "<redacted>" else value
}

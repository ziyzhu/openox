package ai.openox.ox.runtime.services.repository

import ai.openox.ox.diagnostics.OxLog
import ai.openox.ox.runtime.services.Service
import android.icu.text.BreakIterator
import android.icu.util.ULocale
import kotlin.math.ln

data class ServiceHit(val domain: String, val matchedActionID: String?, val matchedAction: String?, val score: Double)

class ServiceSearchIndex {
    private class ActionDoc(val domain: String, val actionID: String?, val actionLabel: String?, val tokens: List<String>) {
        val length: Int get() = tokens.size
    }

    private var docs: List<ActionDoc> = emptyList()
    private var domains: List<String> = emptyList()
    private var idf: Map<String, Double> = emptyMap()
    private var avgLen = 1.0
    private var locale: ULocale = ULocale.ENGLISH
    private var revision: String? = null

    @Synchronized
    fun rebuildLexical(services: List<Service>, locale: String?, revision: String) {
        if (this.revision == revision) return
        val language = language(locale)
        val nextDocs = services.flatMap { flatten(it, language) }
        val frequencies = HashMap<String, Int>()
        nextDocs.forEach { doc -> doc.tokens.toSet().forEach { frequencies.merge(it, 1, Int::plus) } }
        val count = nextDocs.size.toDouble()
        this.locale = language
        docs = nextDocs
        domains = services.map { it.domain }
        idf = frequencies.mapValues { (_, frequency) -> ln(1 + (count - frequency + 0.5) / (frequency + 0.5)) }
        avgLen = if (nextDocs.isEmpty()) 1.0 else nextDocs.sumOf { it.length }.toDouble() / nextDocs.size
        this.revision = revision
        OxLog.info("ServiceSearchIndex.lexical.ready", "docs" to nextDocs.size)
    }

    @Synchronized
    fun search(raw: String): List<ServiceHit> {
        val query = raw.trim()
        if (query.isEmpty()) return emptyList()
        val lexical = bm25(tokenize(query, locale))
        val hits = group(lexicalScores(lexical), domainScores(query))
        OxLog.info("ServiceSearchIndex.search", "chars" to query.length, "lexical" to lexical.size, "hits" to hits.size, "top" to (hits.firstOrNull()?.score ?: 0.0))
        return hits
    }

    private fun flatten(service: Service, language: ULocale): List<ActionDoc> {
        val prefix = listOf(service.title, service.summary).filter { it.isNotEmpty() }.joinToString(". ")
        val actions = service.exposedActions.map { action ->
            val text = listOf(prefix, action.label, action.description.orEmpty()).filter { it.isNotEmpty() }.joinToString(". ")
            ActionDoc(service.domain, action.id, action.label, tokenize(text, language))
        }
        return actions.ifEmpty { if (service.title.isEmpty()) emptyList() else listOf(ActionDoc(service.domain, null, null, tokenize(prefix, language))) }
    }

    private fun bm25(queryTokens: List<String>): Map<Int, Double> {
        val terms = queryTokens.toSet()
        if (docs.isEmpty() || terms.isEmpty()) return emptyMap()
        val scored = HashMap<Int, Double>()
        docs.forEachIndexed { index, doc ->
            if (doc.length == 0) return@forEachIndexed
            var score = 0.0
            for (term in terms) {
                val matches = doc.tokens.filter { it.startsWith(term) }
                if (matches.isEmpty()) continue
                val termIdf = matches.maxOf { idf[it] ?: 0.0 }
                val frequency = matches.size.toDouble()
                score += termIdf * frequency * (K1 + 1) / (frequency + K1 * (1 - B + B * doc.length / avgLen))
            }
            if (score > 0) scored[index] = score
        }
        return scored
    }

    private fun lexicalScores(lexical: Map<Int, Double>): Map<Int, Double> {
        val maximum = lexical.values.maxOrNull() ?: 1.0
        return lexical.mapValues { it.value / maximum }
    }

    private fun domainScores(query: String): Map<String, Double> {
        val identifier = normalizedDomainIdentifier(query)
        if (identifier.isEmpty()) return emptyMap()
        val queryTokens = domainTokens(identifier)
        return domains.mapNotNull { domain ->
            val normalized = normalizedDomainIdentifier(domain)
            val tokens = domainTokens(normalized)
            when {
                normalized == identifier -> domain to 3.0
                normalized.startsWith(identifier) -> domain to 2.0
                queryTokens.isNotEmpty() && queryTokens.all { query -> tokens.any { it.startsWith(query) } } -> domain to 1.75
                else -> null
            }
        }.toMap()
    }

    private fun group(scored: Map<Int, Double>, domainScores: Map<String, Double>): List<ServiceHit> {
        val best = domainScores.mapValuesTo(HashMap()) { (domain, score) -> ServiceHit(domain, null, null, score) }
        for ((index, score) in scored) {
            val doc = docs[index]
            if ((best[doc.domain]?.score ?: Double.NEGATIVE_INFINITY) >= score) continue
            best[doc.domain] = ServiceHit(doc.domain, doc.actionID, doc.actionLabel, score)
        }
        return best.values.sortedByDescending { it.score }
    }

    companion object {
        private const val K1 = 1.5
        private const val B = 0.75
        private val STOPWORDS = setOf(
            "the", "a", "an", "and", "or", "of", "to", "for", "in", "on", "is", "are",
            "your", "you", "with", "by", "this", "that", "my", "me", "it", "as", "at",
            "from", "all", "no", "via", "read", "only",
        )
        private val IGNORED_DOMAIN_TOKENS = setOf("com", "org", "net", "io", "ai", "co", "cn")

        private fun language(locale: String?): ULocale = if (locale?.startsWith("zh") == true) ULocale.SIMPLIFIED_CHINESE else ULocale.ENGLISH

        private fun tokenize(text: String, locale: ULocale): List<String> {
            val normalized = text.lowercase()
            val words = BreakIterator.getWordInstance(locale).apply { setText(normalized) }
            val tokens = mutableListOf<String>()
            var start = words.first()
            var end = words.next()
            while (end != BreakIterator.DONE) {
                if (words.ruleStatus != BreakIterator.WORD_NONE) normalized.substring(start, end).takeIf { it !in STOPWORDS }?.let(tokens::add)
                start = end
                end = words.next()
            }
            return tokens
        }

        fun normalizedDomainIdentifier(value: String): String {
            var result = value.trim().lowercase()
            if (result.any { it.isWhitespace() }) return result
            result = result.substringAfter("://")
            result = result.takeWhile { it != '/' && it != '?' && it != '#' }.removePrefix("www.").trimEnd('.')
            return result
        }

        private fun domainTokens(value: String): List<String> =
            value.split(Regex("[^\\p{L}\\p{N}]+")).filter { it.isNotEmpty() && it !in IGNORED_DOMAIN_TOKENS }
    }
}

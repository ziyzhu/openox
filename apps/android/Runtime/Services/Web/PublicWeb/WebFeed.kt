package ai.openox.ox.runtime.services.web.publicweb

import ai.openox.ox.runtime.vm.OxFunctionError
import android.util.Xml
import java.io.StringReader
import java.net.URI
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import org.xmlpull.v1.XmlPullParser
import org.xmlpull.v1.XmlPullParserException

/**
 * RSS, RDF and Atom feeds as structured metadata plus at most 100 entries, with field text bounded by maxBytes,
 * as iOS WebFeed. Returns null when the document is not a feed.
 */
class WebFeed private constructor(private val sourceURL: URI, maxBytes: Int) {
    class Result(val value: JsonObject, val truncated: Boolean)

    private class Element(val name: String, val namespace: String, val baseURL: URI) {
        val text = StringBuilder()
    }

    private val elements = mutableListOf<Element>()
    private var format: String? = null
    private val metadata = linkedMapOf<String, JsonPrimitive>()
    private val entries = mutableListOf<JsonObject>()
    private var entry: MutableMap<String, JsonPrimitive>? = null
    private var entryDepth: Int? = null
    private var remainingBytes = maxBytes
    private var truncated = false
    private var aborted = false

    private fun start(name: String, namespace: String, attributes: Map<String, String>) {
        val inherited = elements.lastOrNull()?.baseURL ?: sourceURL
        val base = attributes["xml:base"]?.let { runCatching { inherited.resolve(it) }.getOrNull() } ?: inherited
        if (elements.size >= 256) { aborted = true; return }
        elements += Element(name, namespace, base)
        if (elements.size == 1) {
            format = when {
                name == "rss" && namespace.isEmpty() -> "rss"
                name == "RDF" && namespace == "http://www.w3.org/1999/02/22-rdf-syntax-ns#" -> "rdf"
                name == "feed" && namespace == ATOM -> "atom"
                else -> { aborted = true; null }
            }
        }
        if (format == null) return
        val parent = elements.dropLast(1).lastOrNull()?.name
        val isEntry = if (format == "atom") name == "entry" && namespace == ATOM && parent == "feed"
        else name == "item" && (namespace.isEmpty() || namespace == RSS) && (parent == "channel" || parent == "RDF")
        if (isEntry && entryDepth == null) {
            entryDepth = elements.size
            entry = linkedMapOf()
        }
        if (namespace == ATOM && name == "link" && (attributes["rel"] == null || attributes["rel"] == "alternate") && isField) {
            attributes["href"]?.let(::publicLink)?.let { store("url", it) }
        }
    }

    private fun characters(text: String) {
        if (format == null || elements.isEmpty()) return
        val current = elements.last().text
        val allowed = minOf(text.toByteArray().size, maxOf(0, remainingBytes - current.toString().toByteArray().size))
        current.append(prefix(text, allowed))
        if (allowed < text.toByteArray().size) truncated = true
    }

    private fun end() {
        val element = elements.lastOrNull() ?: return
        val text = element.text.toString().trim()
        if (isField && text.isNotEmpty()) {
            val standard = element.namespace.isEmpty() || element.namespace == RSS || element.namespace == ATOM
            when {
                element.name == "title" && standard -> store("title", text)
                element.name == "id" -> store("id", text)
                element.name == "guid" && standard -> store("id", text)
                element.name == "link" && standard && format != "atom" -> publicLink(text)?.let { store("url", it) }
                element.name == "published" -> store("published", text)
                element.name == "pubDate" && standard -> store("published", text)
                element.name == "updated" && standard -> store("updated", text)
                element.name == "description" -> store("summary", text)
                element.name == "summary" && standard -> store("summary", text)
                element.name == "content" && standard -> store("content", text)
                element.name == "encoded" && element.namespace == "http://purl.org/rss/1.0/modules/content/" -> store("content", text)
                element.name == "date" && element.namespace == "http://purl.org/dc/elements/1.1/" -> store("published", text)
            }
        }
        if (entryDepth == elements.size) {
            entry?.takeIf { it.isNotEmpty() }?.let { if (entries.size < 100) entries += JsonObject(it) else truncated = true }
            entry = null
            entryDepth = null
        }
        elements.removeAt(elements.lastIndex)
        val fieldDepth = entryDepth?.plus(1) ?: if (format == "atom") 2 else 3
        if (elements.size >= fieldDepth) {
            val parent = elements.last().text
            parent.append(prefix(element.text.toString(), maxOf(0, remainingBytes - parent.toString().toByteArray().size)))
        }
    }

    private val isField: Boolean get() {
        entryDepth?.let { return elements.size == it + 1 }
        if (format == "atom") return elements.size == 2
        return elements.size == 3 && elements[1].name == "channel"
    }

    private fun publicLink(text: String): String? {
        val url = runCatching { (elements.lastOrNull()?.baseURL ?: sourceURL).resolve(text.trim()) }.getOrNull() ?: return null
        if (url.scheme?.lowercase() !in setOf("http", "https") || url.userInfo != null) return null
        return url.toString()
    }

    private fun store(key: String, value: String) {
        if (entryDepth != null && entries.size >= 100) { truncated = true; return }
        val bounded = prefix(value, remainingBytes)
        remainingBytes -= bounded.toByteArray().size
        if (bounded.length < value.length) truncated = true
        if (entryDepth != null) entry?.put(key, JsonPrimitive(bounded)) else metadata[key] = JsonPrimitive(bounded)
    }

    companion object {
        private const val ATOM = "http://www.w3.org/2005/Atom"
        private const val RSS = "http://purl.org/rss/1.0/"

        fun parse(text: String, url: String, maxBytes: Int): Result? {
            val feed = WebFeed(runCatching { URI(url) }.getOrElse { URI("about:blank") }, maxBytes)
            val parser = Xml.newPullParser().apply {
                setFeature(XmlPullParser.FEATURE_PROCESS_NAMESPACES, true)
                setInput(StringReader(text))
            }
            val valid = try {
                var event = parser.eventType
                while (event != XmlPullParser.END_DOCUMENT && !feed.aborted) {
                    when (event) {
                        XmlPullParser.START_TAG -> feed.start(parser.name, parser.namespace.orEmpty(), (0 until parser.attributeCount).associate {
                            val prefix = parser.getAttributePrefix(it)
                            (if (prefix.isNullOrEmpty()) parser.getAttributeName(it) else "$prefix:${parser.getAttributeName(it)}") to parser.getAttributeValue(it)
                        })
                        XmlPullParser.TEXT, XmlPullParser.CDSECT, XmlPullParser.ENTITY_REF, XmlPullParser.IGNORABLE_WHITESPACE -> feed.characters(parser.text.orEmpty())
                        XmlPullParser.END_TAG -> feed.end()
                    }
                    event = parser.nextToken()
                }
                !feed.aborted
            } catch (_: XmlPullParserException) {
                false
            } catch (_: java.io.IOException) {
                false
            }
            if (feed.format == null) return null
            if (!valid) throw OxFunctionError("fetch_failed", "ox.web.fetch: malformed RSS or Atom feed")
            return Result(JsonObject(feed.metadata + ("entries" to JsonArray(feed.entries))), feed.truncated)
        }

        private fun prefix(text: String, bytes: Int): String {
            val encoded = text.toByteArray()
            if (encoded.size <= bytes) return text
            var end = maxOf(0, bytes)
            while (end > 0 && encoded[end].toInt() and 0xC0 == 0x80) end--
            return String(encoded, 0, end)
        }
    }
}

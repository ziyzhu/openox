package ai.openox.ox.runtime.services.web

import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.addJsonObject
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonArray
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull

/** Merges per-service search pages by canonical URL with reciprocal-rank fusion, as iOS OxSearch+WebSearchMerge. */
object WebSearchMerge {
    private data class Source(val service: String, val rank: Int, val title: String, val url: String?, val snippet: String?) : Comparable<Source> {
        override fun compareTo(other: Source): Int = compareValuesBy(this, other, { it.rank }, { it.service }, { it.url.orEmpty() }, { it.title }, { it.snippet.orEmpty() })
    }

    /** The URL with lowercase scheme and host, no default port, and tracking parameters removed, as iOS canonicalSearchURL. */
    fun canonicalSearchURL(value: String?): String? {
        val url = value?.toHttpUrlOrNull() ?: return null
        val builder = url.newBuilder().query(null)
        for (index in 0 until url.querySize) {
            val name = url.queryParameterName(index)
            if (name.lowercase().startsWith("utm_") || name.lowercase() in TRACKERS) continue
            builder.addQueryParameter(name, url.queryParameterValue(index))
        }
        return builder.build().toString()
    }

    fun merge(pages: List<JsonObject>): JsonArray {
        val canonical = mutableMapOf<String, MutableList<Source>>()
        val groups = mutableListOf<List<Source>>()
        pages.forEach { page ->
            val service = page.text("service") ?: return@forEach
            (page["items"] as? JsonArray).orEmpty().forEachIndexed { index, item ->
                val fields = item as? JsonObject ?: return@forEachIndexed
                val source = Source(service, index + 1, fields.text("title").orEmpty(), fields.text("url"), fields.text("snippet"))
                val key = canonicalSearchURL(source.url)
                if (key == null) groups += listOf(source) else canonical.getOrPut(key) { mutableListOf() } += source
            }
        }
        groups += canonical.values
        val ranked = groups.map { group ->
            val sorted = group.sorted()
            val best = sorted.groupBy { it.service }.mapValues { (_, sources) -> sources.minOf { it.rank } }
            val score = best.toSortedMap().values.sumOf { 1.0 / (60 + it) }
            Triple(score, sorted.first(), sorted)
        }.sortedWith(compareByDescending<Triple<Double, Source, List<Source>>> { it.first }.thenBy { it.second })
        return buildJsonArray {
            ranked.forEach { (score, _, sources) ->
                addJsonObject {
                    put("score", score)
                    putJsonArray("sources") {
                        sources.forEach { source ->
                            addJsonObject {
                                put("service", source.service)
                                put("rank", source.rank)
                            }
                        }
                    }
                }
            }
        }
    }

    private fun JsonObject.text(key: String): String? = (this[key] as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull

    private val TRACKERS = setOf("gclid", "dclid", "fbclid", "msclkid")
}

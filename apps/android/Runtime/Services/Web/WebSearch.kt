package ai.openox.ox.runtime.services.web

import ai.openox.ox.diagnostics.OxLog
import ai.openox.ox.runtime.vm.OxFunctionError
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.async
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.selects.select
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.add
import kotlinx.serialization.json.addJsonObject
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonArray
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull

internal class WebSearch(private val page: suspend (conversation: Int, domain: String, query: String, limit: Int, cursor: String?) -> JsonObject) {
    private sealed interface Outcome {
        data class Found(val page: JsonObject) : Outcome
        data class Failed(val error: OxFunctionError) : Outcome
    }

    suspend fun search(conversation: Int, arguments: JsonObject): JsonElement {
        val query = arguments.text("query").orEmpty()
        if (query.isBlank()) throw OxFunctionError("invalid_argument", "Search query must not be blank.")
        val domains = (arguments["domains"] as? JsonArray)?.map { (it as? JsonPrimitive)?.contentOrNull.orEmpty() } ?: DEFAULT_DOMAINS
        if (domains.size !in 1..6 || domains.toSet().size != domains.size || !domains.all(DOMAIN::matches)) {
            throw OxFunctionError("invalid_argument", "Use one to six unique bare domains.")
        }
        val cursors = arguments["cursors"] as? JsonObject ?: JsonObject(emptyMap())
        if (!domains.containsAll(cursors.keys)) throw OxFunctionError("invalid_argument", "cursors contains an unselected domain.")
        if ((arguments["sessions"] as? JsonObject)?.isNotEmpty() == true) throw OxFunctionError("unavailable", "Searching with a logged-in session is not available on this device yet.")
        val limit = (arguments["limit"] as? JsonPrimitive)?.intOrNull ?: DEFAULT_LIMIT
        val outcomes = arrayOfNulls<Outcome>(domains.size)
        coroutineScope {
            val tasks = domains.mapIndexed { index, domain ->
                async {
                    index to try {
                        Outcome.Found(page(conversation, domain, query, limit, (cursors[domain] as? JsonPrimitive)?.contentOrNull))
                    } catch (error: CancellationException) {
                        throw error
                    } catch (error: OxFunctionError) {
                        if (error.code in FATAL) throw error
                        OxLog.warning("web.search.failed", "service" to "web:$domain", "code" to error.code)
                        Outcome.Failed(error)
                    } catch (error: Exception) {
                        Outcome.Failed(OxFunctionError("operation_failed", error.message ?: "Search failed"))
                    }
                }
            }.toMutableList()
            var deadline: kotlinx.coroutines.Deferred<Unit>? = null
            while (tasks.isNotEmpty()) {
                val finished: Pair<Int, Outcome>? = select {
                    tasks.forEach { task -> task.onAwait { it } }
                    deadline?.onAwait { null }
                }
                if (finished == null) break
                outcomes[finished.first] = finished.second
                tasks.removeAll { it.isCompleted }
                if (deadline == null && finished.second is Outcome.Found) deadline = async { delay(GRACE_MS) }
            }
            tasks.forEach { it.cancel() }
            deadline?.cancel()
        }
        val results = outcomes.mapNotNull { (it as? Outcome.Found)?.page }
        val errors = domains.mapIndexedNotNull { index, domain ->
            when (val outcome = outcomes[index]) {
                is Outcome.Found -> null
                is Outcome.Failed -> failure("web:$domain", outcome.error.code, outcome.error.message.orEmpty(), "Inspect the service search contract before retrying.")
                null -> failure("web:$domain", "timed_out", "Search did not finish within ${GRACE_MS / 1000} seconds after the first domain returned.", "Search this domain alone if its results are needed.")
            }
        }
        if (results.isEmpty()) {
            val message = errors.joinToString("; ") { "${it.text("service")}: ${it.text("code")}: ${it.text("message")}" }
            val recovery = errors.joinToString("; ") { "${it.text("service")}: ${it.text("recovery")}" }
            throw OxFunctionError("all_searches_failed", "$message. $recovery Do not substitute domains or report that no matches exist.")
        }
        OxLog.info("web.search", "domains" to domains.size, "results" to results.sumOf { (it["items"] as? JsonArray)?.size ?: 0 }, "errors" to errors.size)
        return buildJsonObject {
            put("query", query)
            put("results", JsonArray(results))
            put("errors", JsonArray(errors))
            put("mergedResults", merge(results))
        }
    }

    private fun failure(service: String, code: String, message: String, recovery: String) = buildJsonObject {
        put("service", service)
        put("code", code)
        put("message", message)
        put("recovery", recovery)
    }

    private data class Source(val service: String, val rank: Int, val title: String, val url: String?, val snippet: String?) : Comparable<Source> {
        override fun compareTo(other: Source): Int = compareValuesBy(this, other, { it.rank }, { it.service }, { it.url.orEmpty() }, { it.title }, { it.snippet.orEmpty() })
    }

    private fun merge(pages: List<JsonObject>): JsonArray {
        val canonical = mutableMapOf<String, MutableList<Source>>()
        val groups = mutableListOf<List<Source>>()
        pages.forEach { page ->
            val service = page.text("service") ?: return@forEach
            (page["items"] as? JsonArray).orEmpty().forEachIndexed { index, item ->
                val fields = item as? JsonObject ?: return@forEachIndexed
                val source = Source(service, index + 1, fields.text("title").orEmpty(), fields.text("url"), fields.text("snippet"))
                val key = canonicalUrl(source.url)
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

    private fun canonicalUrl(value: String?): String? {
        val url = value?.toHttpUrlOrNull() ?: return null
        val builder = url.newBuilder().query(null)
        for (index in 0 until url.querySize) {
            val name = url.queryParameterName(index)
            if (name.lowercase().startsWith("utm_") || name.lowercase() in TRACKERS) continue
            builder.addQueryParameter(name, url.queryParameterValue(index))
        }
        return builder.build().toString()
    }

    private fun JsonObject.text(key: String): String? = (this[key] as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull

    private companion object {
        val DEFAULT_DOMAINS = listOf("duckduckgo.com", "google.com", "reddit.com", "x.com", "en.wikipedia.org")
        val DOMAIN = Regex("^[a-z0-9.-]+$")
        val FATAL = setOf("cancelled", "permission_denied", "handoff_incomplete")
        val TRACKERS = setOf("gclid", "dclid", "fbclid", "msclkid")
        const val DEFAULT_LIMIT = 10
        const val GRACE_MS = 4_000L
    }
}

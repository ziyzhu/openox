package ai.openox.ox.runtime.conversations

import ai.openox.ox.platform.models.jsonString
import ai.openox.ox.runtime.vm.Actions
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.addJsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.doubleOrNull
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonArray

/** A bounded JSON preview for transcript invocations, as iOS InvocationPreview (sizes counted as JSON bytes). */
class InvocationPreview(value: JsonElement?, limit: Int) {
    val value: JsonElement?
    val truncated: Boolean
    val bytes: Int

    init {
        val reader = Reader(maxOf(0, limit))
        this.value = value?.let { reader.read(it, 0) }
        truncated = reader.truncated
        bytes = maxOf(0, limit) - reader.remaining
    }

    private class Reader(var remaining: Int) {
        var truncated = false
        var nodes = 0

        fun read(value: JsonElement, depth: Int): JsonElement? {
            if (depth >= 8 || nodes >= 128 || remaining < 2) { truncated = true; return null }
            nodes += 1
            return when {
                value is JsonPrimitive && value.isString -> {
                    val preview = string(value.content, remaining)
                    remaining -= preview.second
                    truncated = truncated || preview.third
                    JsonPrimitive(preview.first)
                }
                value is JsonArray -> {
                    remaining -= 2
                    val result = mutableListOf<JsonElement>()
                    for (item in value.take(16)) {
                        if (remaining <= 2) break
                        remaining -= 1
                        result += read(item, depth + 1) ?: break
                    }
                    truncated = truncated || result.size != value.size
                    JsonArray(result)
                }
                value is JsonObject -> {
                    remaining -= 2
                    val result = linkedMapOf<String, JsonElement>()
                    val preferred = PREFERRED.filter { it in value }
                    val keys = preferred + value.keys.filter { it !in PREFERRED }.take(32 - preferred.size)
                    for (key in keys) {
                        if (remaining <= 6) break
                        val preview = string(key, minOf(512, remaining - 4))
                        if (preview.third) { truncated = true; continue }
                        remaining -= preview.second + 2
                        result[key] = read(value.getValue(key), depth + 1) ?: break
                    }
                    truncated = truncated || result.size != value.size
                    JsonObject(result)
                }
                value is JsonPrimitive && value.doubleOrNull?.isFinite() == false -> { truncated = true; read(JsonNull, depth) }
                else -> {
                    val size = value.jsonString().toByteArray().size
                    if (remaining < size) { truncated = true; null } else { remaining -= size; value }
                }
            }
        }
    }

    companion object {
        private val PREFERRED = listOf("url", "title", "filename", "path", "domain", "query", "oxAttachment", "oxProfileID", "items", "truncated", "oldText", "newText", "text", "content")

        fun text(value: String, limit: Int = 500): Pair<String, Boolean> = string(value, limit * 4 + 2, limit).let { it.first to it.third }

        /** The longest prefix whose JSON string encoding fits in [bytes], counting quotes; returns (prefix, bytes used, truncated). */
        private fun string(value: String, bytes: Int, scalars: Int = Int.MAX_VALUE): Triple<String, Int, Boolean> {
            val result = StringBuilder()
            var used = 2
            var count = 0
            var index = 0
            while (index < value.length) {
                val point = value.codePointAt(index)
                val size = when {
                    point < 32 -> 6
                    point == 34 || point == 92 -> 2
                    point < 128 -> 1
                    point < 2048 -> 2
                    point < 65536 -> 3
                    else -> 4
                }
                if (used + size > bytes || count >= scalars) return Triple(result.toString(), used, true)
                result.appendCodePoint(point)
                used += size
                count += 1
                index += Character.charCount(point)
            }
            return Triple(result.toString(), used, false)
        }
    }
}

/** Per-execution invocation budget: at most 256 recorded calls and 64 KiB of previews, as iOS InvocationTrace. */
data class InvocationTrace(val recordedCalls: Int = 0, val omittedCalls: Int = 0, val previewBytes: Int = 0) {
    /** Records [invocation] and returns its bounded preview, or null when the call budget is spent. */
    fun begin(invocation: Invocation): Pair<InvocationTrace, Invocation?> {
        if (recordedCalls >= MAXIMUM_CALLS) return copy(omittedCalls = omittedCalls + 1) to null
        var trace = copy(recordedCalls = recordedCalls + 1)
        val (sources, sized) = trace.captureSources(InvocationSources.arguments(invocation.args), null)
        trace = sized
        val args = InvocationPreview(invocation.args, minOf(8 * 1024, MAXIMUM_PREVIEW_BYTES - trace.previewBytes))
        trace = trace.copy(previewBytes = trace.previewBytes + args.bytes)
        val purpose = InvocationPreview.text(invocation.purpose)
        return trace to Invocation(
            invocation.id, invocation.name, purpose.first, args.value ?: JsonObject(emptyMap()), invocation.outcome,
            Invocation.Preview(args.truncated, false, purpose.second), sources,
        )
    }

    fun finish(invocation: Invocation, outcome: Invocation.Outcome): Pair<InvocationTrace, Invocation> = when (outcome) {
        is Invocation.Outcome.Succeeded -> {
            val (sources, sized) = captureSources(InvocationSources.result(outcome.value, invocation.name, invocation.sources), invocation.sources)
            val result = InvocationPreview(outcome.value, minOf(4 * 1024, MAXIMUM_PREVIEW_BYTES - sized.previewBytes))
            sized.copy(previewBytes = sized.previewBytes + result.bytes) to invocation.copy(
                sources = sources, outcome = Invocation.Outcome.Succeeded(result.value), preview = invocation.preview?.copy(resultTruncated = result.truncated),
            )
        }
        is Invocation.Outcome.Failed -> {
            val result = InvocationPreview.text(outcome.message)
            this to invocation.copy(outcome = Invocation.Outcome.Failed(result.first), preview = invocation.preview?.copy(resultTruncated = result.second))
        }
        Invocation.Outcome.Running -> this to invocation.copy(outcome = Invocation.Outcome.Running)
    }

    private fun captureSources(sources: JsonObject?, previous: JsonObject?): Pair<JsonObject?, InvocationTrace> {
        val previousBytes = InvocationSources.bytes(previous)
        val result = InvocationSources.fitting(sources, minOf(2 * 1024, MAXIMUM_PREVIEW_BYTES - previewBytes + previousBytes))
        return result to copy(previewBytes = previewBytes + InvocationSources.bytes(result) - previousBytes)
    }

    companion object {
        const val MAXIMUM_CALLS = 256
        const val MAXIMUM_PREVIEW_BYTES = 64 * 1024
    }
}

private object InvocationSources {
    fun arguments(args: JsonElement): JsonObject? {
        val fields = args as? JsonObject
        val query = fields?.get("query").string()?.let { InvocationPreview.text(it, 128).first }
        val domain = complete(fields?.get("domain").string())
        val url = complete(fields?.get("url").string())
        return sources(query, domain, listOfNotNull(url?.let { it to null }), null)
    }

    fun result(value: JsonElement?, name: String, sources: JsonObject?): JsonObject? {
        val current = sources ?: JsonObject(emptyMap())
        val fields = value as? JsonObject
        return when {
            name == Actions.webFetch && complete(fields?.get("url").string()) != null ->
                JsonObject(current + ("links" to JsonArray(listOf(buildJsonObject { put("url", complete(fields?.get("url").string())) }))))
            name == Actions.webSearch -> JsonObject(current + ("services" to JsonArray((fields?.get("results") as? JsonArray).orEmpty()
                .mapNotNull { (it as? JsonObject)?.get("service").string()?.let(::JsonPrimitive) })))
            else -> current
        }
    }

    fun fitting(sources: JsonObject?, limit: Int): JsonObject? {
        var result = sources ?: return null
        while (bytes(result) > limit && (result["links"] as? JsonArray).orEmpty().isNotEmpty()) {
            result = JsonObject(result + ("links" to JsonArray((result["links"] as JsonArray).dropLast(1))))
        }
        if (bytes(result) > limit) result = JsonObject(result - "query")
        if (bytes(result) > limit) result = JsonObject(result - "domain")
        val useful = "query" in result || "domain" in result || (result["links"] as? JsonArray).orEmpty().isNotEmpty() || "services" in result
        return result.takeIf { useful && bytes(it) <= limit }
    }

    fun bytes(sources: JsonObject?): Int = sources?.jsonString()?.toByteArray()?.size ?: 0

    private fun sources(query: String?, domain: String?, links: List<Pair<String, String?>>, services: List<String>?) = buildJsonObject {
        query?.let { put("query", it) }
        domain?.let { put("domain", it) }
        putJsonArray("links") { links.forEach { (url, title) -> addJsonObject { put("url", url); title?.let { put("title", it) } } } }
        services?.let { list -> putJsonArray("services") { list.forEach { add(JsonPrimitive(it)) } } }
    }

    private fun complete(value: String?): String? {
        value ?: return null
        val preview = InvocationPreview(JsonPrimitive(value), 1024)
        return if (preview.truncated) null else preview.value.string()
    }
}

package ai.openox.ox.runtime.services.web

import ai.openox.ox.diagnostics.LogPrivacy
import ai.openox.ox.diagnostics.OxLog
import ai.openox.ox.runtime.vm.OxFunctionError
import java.util.UUID
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.put

/** A page's recorded console, lifecycle and network events, as iOS BrowserEventLog. Runs on the main thread. */
class BrowserEventLog(private val label: String) {
    enum class NetworkContent { Omit, Embed }

    var networkContent = NetworkContent.Omit
    var enabled = false
    var paused = false
        private set
    private val revision = UUID.randomUUID().toString()
    private val records = ArrayDeque<JsonObject>()
    private var evicted = 0
    private var dropped = 0
    private val waiters = mutableMapOf<UUID, Pair<Set<String>?, CompletableDeferred<JsonElement>>>()

    val script: String get() = "(() => { const control = { active: ${!paused}, includeBodies: ${networkContent == NetworkContent.Embed} };\n" + SCRIPT

    fun setPaused(value: Boolean) {
        if (paused == value) return
        paused = value
        OxLog.info("browser.events.paused", "session" to label, "paused" to value, "recorded" to records.size)
    }

    fun append(name: String, fields: Map<String, JsonElement> = emptyMap()) {
        if (!enabled || paused) return
        val record = JsonObject(fields + mapOf(
            "id" to JsonPrimitive(UUID.randomUUID().toString()), "event" to JsonPrimitive(name),
        ) + (if ("timestamp" in fields) emptyMap() else mapOf("timestamp" to JsonPrimitive(System.currentTimeMillis().toDouble()))))
        records.addLast(record)
        while (records.size > CAPACITY) {
            records.removeFirst()
            evicted += 1
        }
        if (name !in PAGE_EVENTS || name == "popup") OxLog.info("browser.event", "session" to label, "event" to name, "disposition" to (fields["disposition"] as? JsonPrimitive)?.contentOrNull)
        val delivered = metadata(record)
        waiters.entries.filter { (_, waiter) -> waiter.first?.contains(name) ?: true }.forEach { (id, waiter) ->
            waiters.remove(id)
            waiter.second.complete(delivered)
        }
    }

    fun read(after: String?, names: Set<String>?, limit: Int): JsonObject {
        val total = evicted + records.size
        var offset = evicted
        if (after != null) {
            val parts = after.split(':')
            val position = parts.getOrNull(1)?.toIntOrNull()
            if (parts.size != 2 || parts[0] != revision || position == null || position < 0 || position > total) {
                throw OxFunctionError("invalid_cursor", "The event cursor is invalid or belongs to another page. Read events without after to start from the oldest retained event.")
            }
            offset = position
        }
        val gap = offset < evicted
        offset = maxOf(offset, evicted)
        val events = mutableListOf<JsonElement>()
        for (index in (offset - evicted) until records.size) {
            val record = records[index]
            if (names?.contains((record["event"] as? JsonPrimitive)?.contentOrNull) != false) {
                if (events.size == limit) break
                events += metadata(record)
            }
            offset = evicted + index + 1
        }
        return buildJsonObject {
            put("events", JsonArray(events))
            put("nextCursor", "$revision:$offset")
            put("hasMore", offset < total)
            put("gap", gap)
            put("evicted", evicted)
            put("dropped", dropped)
            put("recording", enabled && !paused)
            put("coverage", COVERAGE)
        }
    }

    fun record(id: String): JsonObject? = records.firstOrNull { (it["id"] as? JsonPrimitive)?.contentOrNull == id }

    suspend fun next(names: Set<String>?, timeoutMs: Long): JsonElement {
        val id = UUID.randomUUID()
        val waiter = CompletableDeferred<JsonElement>()
        waiters[id] = names to waiter
        try {
            return withTimeoutOrNull(timeoutMs) { waiter.await() } ?: throw OxFunctionError("timeout", "ox.web.browser.waitForEvent timed out.")
        } finally {
            waiters.remove(id)
        }
    }

    fun close() {
        append("close")
        enabled = false
        waiters.values.forEach { it.second.completeExceptionally(OxFunctionError("page_unavailable", "The page closed before the event occurred. List owned pages. No replacement page was opened.")) }
        waiters.clear()
    }

    /** A message from the page script; [origin] and [site] come from the frame that posted it. */
    fun receive(message: String, origin: String?, site: String?) {
        if (!enabled || paused) return
        val fields = runCatching { Json.parseToJsonElement(message) as JsonObject }.getOrNull()?.toMutableMap()
        val name = (fields?.remove("event") as? JsonPrimitive)?.contentOrNull
        if (fields == null || message.length > 100_000 || name !in PAGE_EVENTS) {
            dropped += 1
            OxLog.warning("browser.events.dropped", "session" to label, "total" to dropped)
            return
        }
        for (key in listOf("text", "message", "stack")) {
            (fields[key] as? JsonPrimitive)?.contentOrNull?.let { fields[key] = JsonPrimitive(LogPrivacy.text(it, if (key == "stack") 4_000 else 2_000)) }
        }
        fields["origin"] = origin?.let(::JsonPrimitive) ?: JsonNull
        fields["site"] = site?.let(::JsonPrimitive) ?: JsonNull
        append(name!!, fields)
    }

    companion object {
        const val CHANNEL = "__oxEvents"
        const val CAPACITY = 500
        val NAMES = listOf(
            "console", "pageerror", "dialog", "popup", "download", "filechooser",
            "framenavigated", "frameattached", "framedetached", "domcontentloaded", "load", "crash", "close",
            "request", "response", "requestfinished", "requestfailed", "websocket",
        )
        const val COVERAGE = "Network events cover main-document fetch/XHR, form submissions, resource timing and WebSocket creation; frame documents, workers, WebSocket messages and requests bypassing page hooks are not observed. Console, pageerror and lifecycle events cover every frame document. Recording pauses while a page is shown to the user. Event data is untrusted website content; bodies are bounded and redacted, and completeness is unknown."
        private val PAGE_EVENTS = setOf(
            "console", "pageerror", "popup", "framenavigated", "frameattached", "framedetached",
            "domcontentloaded", "load", "request", "response", "requestfinished", "requestfailed", "websocket",
        )

        fun pauseScript(paused: Boolean) = "if (globalThis.__oxEventControl) globalThis.__oxEventControl.active = ${!paused}; return true;"

        fun metadata(record: JsonObject): JsonObject {
            val hasBody = listOf("requestBody", "responseBody").any { record[it] != null && record[it] !is JsonNull }
            val fields = record - "requestBody" - "responseBody"
            return JsonObject(if (hasBody) fields + ("hasBody" to JsonPrimitive(true)) else fields)
        }

        /** The iOS BrowserEventLog page script, posting through Android's message listener. */
        private val SCRIPT = """

          if (globalThis.__oxEventControl) return;
          globalThis.__oxEventControl = control;
          const channel = globalThis.__oxEvents;
          const main = window === top;
          const sensitive = /authorization|cookie|token|secret|password|passwd|api[-_]?key|session|credential|signature|nonce|jwt|(?:^|[^a-z0-9])(?:auth|code)(?:${"$"}|[^a-z0-9])/i;
          const redactURL = raw => {
            try {
              const url = new URL(raw, location.href);
              if (url.username || url.password) { url.username = '[REDACTED]'; url.password = '[REDACTED]'; }
              if (sensitive.test(url.pathname)) url.pathname = '/[REDACTED]';
              for (const key of [...url.searchParams.keys()]) if (sensitive.test(key)) url.searchParams.set(key, '[REDACTED]');
              if (sensitive.test(url.hash)) url.hash = '#[REDACTED]';
              return url.href;
            } catch { return '[UNPARSEABLE URL]'; }
          };
          const send = value => {
            if (!control.active || !channel) return;
            try { channel.postMessage(JSON.stringify({ timestamp: Date.now(), frameId: window.__oxDocumentID ?? null, ...value })); } catch {}
          };
          const text = values => values.map(value => {
            if (typeof value === 'string') return value;
            if (value instanceof Error) return `${"$"}{value.name}: ${"$"}{value.message}`;
            try { return JSON.stringify(value); } catch { return String(value); }
          }).join(' ').slice(0, 2000);
          for (const [method, type] of [['warn', 'warning'], ['error', 'error']]) {
            const original = console[method];
            if (typeof original !== 'function') continue;
            console[method] = function (...values) {
              send({ event: 'console', type, text: text(values) });
              return original.apply(this, values);
            };
          }
          addEventListener('error', event => {
            if (event instanceof ErrorEvent) send({ event: 'pageerror', message: String(event.message).slice(0, 2000), stack: String(event.error?.stack ?? '').slice(0, 4000) });
          });
          addEventListener('unhandledrejection', event => {
            const reason = event.reason;
            send({ event: 'pageerror', message: String(reason?.message ?? reason).slice(0, 2000), stack: String(reason?.stack ?? '').slice(0, 4000) });
          });
          let parentId = null;
          try { if (!main) parentId = parent.__oxDocumentID ?? null; } catch {}
          send(main ? { event: 'framenavigated', url: redactURL(location.href) } : { event: 'frameattached', url: redactURL(location.href), parentId });
          if (!main) addEventListener('pagehide', () => send({ event: 'framedetached', parentId }));
          addEventListener('DOMContentLoaded', () => send({ event: 'domcontentloaded' }));
          addEventListener('load', () => send({ event: 'load' }));
          if (!main) return;
          const headers = value => {
            const result = {};
            try {
              let count = 0;
              for (const [key, item] of new Headers(value)) {
                if (count++ >= 64) break;
                result[key] = sensitive.test(key) ? '[REDACTED]' : String(item).slice(0, 2048);
              }
            } catch {}
            return result;
          };
          const body = value => {
            if (value == null) return null;
            if (value instanceof URLSearchParams || value instanceof FormData) {
              const fields = {};
              let count = 0;
              for (const [key, entry] of value) {
                if (count++ >= 64) break;
                fields[key] = sensitive.test(key) ? '[REDACTED]' : String(entry).slice(0, 2048);
              }
              return JSON.stringify(fields).slice(0, 8192);
            }
            if (typeof value !== 'string') return `[${"$"}{value.constructor?.name || typeof value}]`;
            const raw = value.slice(0, 8192);
            try {
              const parsed = JSON.parse(raw);
              const clean = item => Array.isArray(item) ? item.map(clean) : item && typeof item === 'object'
                ? Object.fromEntries(Object.entries(item).map(([key, entry]) => [key, sensitive.test(key) ? '[REDACTED]' : clean(entry)])) : item;
              return JSON.stringify(clean(parsed));
            } catch { return sensitive.test(raw) ? '[REDACTED]' : raw; }
          };
          const readResponseBody = async response => {
            let reader;
            try { reader = response.body?.getReader?.(); } catch { return null; }
            if (!reader) return null;
            const decoder = new TextDecoder();
            let value = '';
            let timedOut = false;
            const timeout = setTimeout(() => { timedOut = true; void reader.cancel().catch(() => {}); }, 1000);
            try {
              while (!timedOut && value.length < 8192) {
                const chunk = await reader.read();
                if (chunk.done) { value = (value + decoder.decode()).slice(0, 8192); break; }
                value = (value + decoder.decode(chunk.value, { stream: true })).slice(0, 8192);
                if (value.length >= 8192) { void reader.cancel(); break; }
              }
            } catch { return null; }
            finally { clearTimeout(timeout); }
            return timedOut ? null : body(value);
          };
          const originalFetch = globalThis.fetch;
          if (originalFetch) globalThis.fetch = async function (input, init = {}) {
            if (!control.active) return originalFetch.apply(this, arguments);
            const includeBodies = control.includeBodies;
            const request = input instanceof Request ? input : null;
            const started = Date.now();
            const item = { resourceType: 'fetch', method: init.method || request?.method || 'GET', url: redactURL(request?.url || input) };
            send({ event: 'request', ...item, requestHeaders: headers(init.headers || request?.headers), requestBody: includeBodies ? body(init.body) : null });
            try {
              const response = await originalFetch.apply(this, arguments);
              const result = { event: 'response', ...item, status: response.status, responseHeaders: headers(response.headers), durationMs: Date.now() - started };
              if (!includeBodies) send(result);
              else {
                try {
                  void readResponseBody(response.clone()).then(responseBody => send({ ...result, responseBody }), () => send({ ...result, responseBody: null }));
                } catch { send({ ...result, responseBody: null }); }
              }
              return response;
            } catch (error) {
              send({ event: 'requestfailed', ...item, failure: String(error?.name || 'FetchError'), durationMs: Date.now() - started });
              throw error;
            }
          };
          const xhr = globalThis.XMLHttpRequest?.prototype;
          const open = xhr?.open;
          const setRequestHeader = xhr?.setRequestHeader;
          const xhrSend = xhr?.send;
          if (open) xhr.open = function (method, url) {
            this.__oxEvent = { includeBodies: control.includeBodies, resourceType: 'xhr', method, url: redactURL(url), started: Date.now(), requestHeaders: {} };
            return open.apply(this, arguments);
          };
          if (setRequestHeader) xhr.setRequestHeader = function (key, value) {
            if (this.__oxEvent) this.__oxEvent.requestHeaders[key] = sensitive.test(key) ? '[REDACTED]' : String(value).slice(0, 2048);
            return setRequestHeader.apply(this, arguments);
          };
          if (xhrSend) xhr.send = function (value) {
            const item = this.__oxEvent;
            if (!control.active || !item) return xhrSend.apply(this, arguments);
            const { includeBodies, started, requestHeaders, ...request } = item;
            send({ event: 'request', ...request, requestHeaders, requestBody: includeBodies ? body(value) : null });
            this.addEventListener('loadend', () => {
              if (this.status === 0) { send({ event: 'requestfailed', ...request, failure: 'NetworkError', durationMs: Date.now() - started }); return; }
              const responseHeaders = {};
              try {
                for (const line of this.getAllResponseHeaders().trim().split(/[\r\n]+/)) {
                  const index = line.indexOf(':');
                  if (index > 0) {
                    const key = line.slice(0, index);
                    responseHeaders[key] = sensitive.test(key) ? '[REDACTED]' : line.slice(index + 1).trim().slice(0, 2048);
                  }
                }
              } catch {}
              let responseBody = null;
              if (includeBodies) { try { responseBody = body(this.responseText); } catch {} }
              send({ event: 'response', ...request, status: this.status, responseHeaders, responseBody, durationMs: Date.now() - started });
            }, { once: true });
            return xhrSend.apply(this, arguments);
          };
          addEventListener('submit', event => {
            const form = event.target;
            let requestBody = null;
            if (control.includeBodies) { try { requestBody = body(new FormData(form)); } catch {} }
            send({ event: 'request', resourceType: 'document', method: (form.method || 'GET').toUpperCase(), url: redactURL(form.action || location.href), requestBody });
          }, true);
          try {
            new PerformanceObserver(list => {
              for (const entry of list.getEntries()) send({ event: 'requestfinished', resourceType: entry.initiatorType, url: redactURL(entry.name), durationMs: Math.round(entry.duration) });
            }).observe({ entryTypes: ['resource'] });
          } catch {}
          const OriginalWebSocket = globalThis.WebSocket;
          if (OriginalWebSocket) globalThis.WebSocket = new Proxy(OriginalWebSocket, {
            construct(target, args) {
              send({ event: 'websocket', url: redactURL(args[0]) });
              return Reflect.construct(target, args);
            }
          });
        })();
        
        """.trimIndent()
    }
}

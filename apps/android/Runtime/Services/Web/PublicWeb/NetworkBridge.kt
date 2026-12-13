package ai.openox.ox.runtime.services.web.publicweb

import ai.openox.ox.diagnostics.LogPrivacy
import ai.openox.ox.diagnostics.OxLog
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.intOrNull

object NetworkBridge : WebViewBridge {
    override val channelName = "oxNetwork"

    override fun handle(message: JsonObject, tag: String) {
        fun field(key: String) = (message[key] as? JsonPrimitive)?.contentOrNull
        val via = field("via") ?: "?"
        val method = field("method") ?: "?"
        val url = LogPrivacy.url(field("url") ?: "?")
        val error = field("error")
        val status = (message["status"] as? JsonPrimitive)?.intOrNull
        when {
            error != null -> OxLog.error("NetworkBridge", "domain" to tag, "via" to via, "method" to method, "url" to url, "failure" to LogPrivacy.text(error))
            status != null -> OxLog.warning("NetworkBridge", "domain" to tag, "via" to via, "method" to method, "url" to url, "status" to status)
        }
    }

    override val js: String = """
        (() => {
          const post = (body) => {
            try { globalThis.oxNetwork?.postMessage(JSON.stringify(body)); } catch {}
          };

          const origFetch = window.fetch?.bind(window);
          if (origFetch) {
            window.fetch = async (input, init) => {
              const url = typeof input === 'string' ? input : (input?.url ?? String(input));
              const method = (init?.method || (typeof input === 'object' && input?.method) || 'GET').toUpperCase();
              let res;
              try {
                res = await origFetch(input, init);
              } catch (e) {
                post({ via: 'fetch', method, url, error: e?.message ?? String(e) });
                throw e;
              }
              if (!res.ok) post({ via: 'fetch', method, url, status: res.status });
              return res;
            };
          }

          const XHR = window.XMLHttpRequest;
          if (XHR) {
            const origOpen = XHR.prototype.open;
            const origSend = XHR.prototype.send;
            XHR.prototype.open = function (method, url, ...rest) {
              this.__networkRequest = { method: String(method || 'GET').toUpperCase(), url: String(url) };
              return origOpen.call(this, method, url, ...rest);
            };
            XHR.prototype.send = function (...args) {
              const info = this.__networkRequest || { method: '?', url: '?' };
              this.addEventListener('error', () => {
                post({ via: 'xhr', method: info.method, url: info.url, error: 'network error' });
              });
              this.addEventListener('load', () => {
                if (this.status >= 400) post({ via: 'xhr', method: info.method, url: info.url, status: this.status });
              });
              return origSend.apply(this, args);
            };
          }
        })();
    """.trimIndent()
}

package ai.openox.ox.runtime.services.web.publicweb

import ai.openox.ox.diagnostics.LogPrivacy
import ai.openox.ox.diagnostics.OxLog
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull

object ConsoleBridge : WebViewBridge {
    override val channelName = "oxConsole"

    override fun handle(message: JsonObject, tag: String) {
        val level = (message["level"] as? JsonPrimitive)?.contentOrNull ?: "log"
        val text = LogPrivacy.text((message["msg"] as? JsonPrimitive)?.contentOrNull.orEmpty())
        when (level) {
            "error" -> OxLog.error("ConsoleBridge", "domain" to tag, "message" to text)
            "warn" -> OxLog.warning("ConsoleBridge", "domain" to tag, "message" to text)
            else -> OxLog.debug("ConsoleBridge", "domain" to tag, "message" to text)
        }
    }

    override val js: String = """
        (() => {
          const post = (level, args) => {
            try {
              const msg = args.map(a => {
                if (typeof a === 'string') return a;
                try { return JSON.stringify(a); } catch { return String(a); }
              }).join(' ');
              globalThis.oxConsole?.postMessage(JSON.stringify({ level, msg }));
            } catch {}
          };
          for (const level of ['log','warn','error','info','debug']) {
            const orig = console[level]?.bind(console);
            console[level] = (...args) => { post(level, args); orig?.(...args); };
          }
          window.addEventListener('error', (e) => {
            post('error', ['[uncaught]', e.message, (e.filename || '') + ':' + (e.lineno || 0)]);
          });
          window.addEventListener('unhandledrejection', (e) => {
            post('error', ['[unhandled rejection]', e.reason?.message ?? String(e.reason)]);
          });
        })();
    """.trimIndent()
}

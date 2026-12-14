package ai.openox.ox.runtime.services.web

import ai.openox.ox.diagnostics.OxLog
import android.net.Uri
import android.webkit.WebView
import androidx.webkit.ScriptHandler
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull

class LoginCapture {
    class Value(val text: String, val host: String)

    private var username: Value? = null
    private var email: Value? = null
    private var password: Value? = null
    private var page: BrowserSession? = null
    private var credentials = false
    private val handles = mutableListOf<ScriptHandler>()
    private val recorded = mutableListOf<JsonObject>()
    private var flowBytes = 0

    val steps: List<JsonObject> get() = recorded
    var truncated = false
        private set

    fun install(page: BrowserSession, credentials: Boolean) {
        this.page = page
        this.credentials = credentials
        page.loginCapture = this
        val scripts = listOfNotNull(flowScript, script.takeIf { credentials })
        scripts.forEach { source ->
            if (WebViewFeature.isFeatureSupported(WebViewFeature.DOCUMENT_START_SCRIPT)) handles += WebViewCompat.addDocumentStartJavaScript(page.view, source, setOf("*"))
            page.view.evaluateJavascript(source, null)
        }
        OxLog.info("LoginCapture.install", "page" to page.logLabel, "credentials" to credentials)
    }

    fun remove() {
        val page = page ?: return
        if (WebViewFeature.isFeatureSupported(WebViewFeature.DOCUMENT_START_SCRIPT)) handles.forEach(ScriptHandler::remove)
        handles.clear()
        if (page.isOpen) page.view.evaluateJavascript("window.__oxLoginFlow?.stop(); window.__oxLoginCapture?.stop();", null)
        if (page.loginCapture === this) page.loginCapture = null
        this.page = null
    }

    fun discard() {
        remove()
        username = null
        email = null
        password = null
        recorded.clear()
    }

    private fun receive(channel: String, message: String, origin: Uri, isMainFrame: Boolean) {
        val body = runCatching { Json.parseToJsonElement(message) }.getOrNull() as? JsonObject ?: return
        if (channel == flowChannelName) return recordStep(body, origin, isMainFrame)
        if (!credentials) return
        val kind = body.text("kind") ?: return
        val text = body.text("value")?.takeIf { it.isNotEmpty() && it.length <= 1024 } ?: return
        val value = Value(text, origin.host.orEmpty().lowercase())
        when (kind) {
            "username" -> username = value
            "email" -> email = value
            "password" -> {
                body.text("username")?.let { submitted ->
                    if (!isMainFrame || origin.scheme != "https" || submitted.isEmpty() || submitted.length > 1024) return
                    username = Value(submitted, value.host)
                }
                password = value
            }
        }
    }

    private fun recordStep(body: JsonObject, origin: Uri, isMainFrame: Boolean) {
        if (page == null || origin.scheme != "https") return
        val event = body.text("event")?.takeIf { it in setOf("page", "focus", "click", "submit") } ?: return
        val route = body.text("route")?.takeIf { it.length <= 256 } ?: return
        val controls = (body["controls"] as? JsonArray)?.takeIf { it.size <= 16 } ?: return
        if (recorded.size >= 64) {
            truncated = true
            return
        }
        val port = origin.port.takeIf { it > 0 && it != 443 }?.let { ":$it" }.orEmpty()
        val fields = buildMap<String, JsonElement> {
            put("event", JsonPrimitive(event))
            put("origin", JsonPrimitive("https://${origin.host}$port"))
            put("mainFrame", JsonPrimitive(isMainFrame))
            put("route", JsonPrimitive(route))
            put("controls", JsonArray(controls.mapNotNull { (it as? JsonObject)?.let(::flowControl) }))
            (body["target"] as? JsonObject)?.let(::flowControl)?.let { put("target", it) }
        }
        val step = JsonObject(fields)
        if (recorded.lastOrNull() == step) return
        val bytes = step.toString().toByteArray().size
        if (flowBytes + bytes > 48_000) {
            truncated = true
            return
        }
        flowBytes += bytes
        recorded += step
    }

    private fun flowControl(body: JsonObject): JsonObject? {
        val selector = body.text("selector")?.takeIf { it.length <= 1024 && SELECTOR.matches(it) } ?: return null
        val kind = body.text("kind")?.takeIf { it in setOf("username", "password", "code", "text", "button", "link", "form", "select") } ?: return null
        val intent = body.text("intent")?.takeIf { it in flowIntents }
        return JsonObject(listOfNotNull("selector" to JsonPrimitive(selector), "kind" to JsonPrimitive(kind), intent?.let { "intent" to JsonPrimitive(it) }).toMap())
    }

    fun credential(): Pair<String, Map<String, String>>? {
        val password = password ?: return null
        val owner = password.host
        val name = listOfNotNull(username, email).firstOrNull { sameSite(it.host, owner) }?.text?.takeIf(String::isNotEmpty) ?: return null
        return owner to mapOf("username" to name, "password" to password.text)
    }

    companion object {
        const val channelName = "oxLoginCapture"
        const val flowChannelName = "oxLoginFlow"
        private val SELECTOR = Regex("^[a-z0-9*:()> \\-]+$")

        private fun JsonObject.text(key: String): String? = (this[key] as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull

        private fun sameSite(lhs: String, rhs: String): Boolean = lhs == rhs || lhs.endsWith(".$rhs") || rhs.endsWith(".$lhs")

        internal fun installChannels(view: WebView, page: BrowserSession) {
            if (!WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)) return
            listOf(channelName, flowChannelName).forEach { channel ->
                WebViewCompat.addWebMessageListener(view, channel, setOf("*")) { _, message, origin, isMainFrame, _ ->
                    page.loginCapture?.receive(channel, message.data.orEmpty(), origin, isMainFrame)
                }
            }
        }

        val script = """
            (() => {
              if (window.__oxLoginCapture) return;
              const kind = element => {
                if (!(element instanceof HTMLInputElement)) return null;
                const tokens = (element.getAttribute("autocomplete") || "").toLowerCase().split(/\s+/);
                if (tokens.includes("current-password")) return "password";
                if (tokens.includes("username")) return "username";
                if (tokens.includes("email")) return "email";
                return null;
              };
              const post = element => {
                const type = kind(element);
                if (!type || !element.value) return;
                try { oxLoginCapture.postMessage(JSON.stringify({ kind: type, value: element.value })); } catch { stop(); }
              };
              const submitted = event => {
                const form = event.target;
                if (!event.isTrusted || window !== top || !(form instanceof HTMLFormElement)) return;
                const submitter = event.submitter;
                const label = (submitter instanceof HTMLInputElement ? submitter.value : submitter?.textContent ?? "")
                  .trim().toLowerCase().replace(/\s+/g, " ");
                if (!["sign in", "log in", "login"].includes(label)) return;
                const inputs = Array.from(form.elements).filter(element => element instanceof HTMLInputElement);
                const passwords = inputs.filter(element => element.type === "password");
                const usernames = inputs.filter(element => ["username", "email"].includes(kind(element)));
                if (passwords.length !== 1 || usernames.length !== 1) return;
                const [password] = passwords;
                const [username] = usernames;
                if (password.hasAttribute("autocomplete") || [username, password].some(element =>
                  element.matches(":disabled") || !element.getClientRects().length || !element.value)) return;
                try {
                  oxLoginCapture.postMessage(JSON.stringify({ kind: "password", value: password.value, username: username.value }));
                } catch { stop(); }
              };
              const events = ["input", "change", "blur"];
              const changed = event => post(event.composedPath?.()[0] ?? event.target);
              const leaving = () => document.querySelectorAll("input[autocomplete]").forEach(post);
              const stop = () => {
                events.forEach(type => document.removeEventListener(type, changed, true));
                document.removeEventListener("submit", submitted, true);
                window.removeEventListener("pagehide", leaving, true);
                delete window.__oxLoginCapture;
              };
              events.forEach(type => document.addEventListener(type, changed, true));
              document.addEventListener("submit", submitted, true);
              window.addEventListener("pagehide", leaving, true);
              window.__oxLoginCapture = { stop };
            })();
        """.trimIndent()
    }
}

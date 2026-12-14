package ai.openox.ox.runtime.services.api

import ai.openox.ox.diagnostics.OxLog
import ai.openox.ox.platform.models.JSONSchemaValidator
import ai.openox.ox.runtime.vm.JavaScript
import ai.openox.ox.runtime.vm.OxFunctionError
import com.dokar.quickjs.binding.asyncFunction
import com.dokar.quickjs.binding.function
import java.io.IOException
import java.util.concurrent.TimeUnit
import kotlin.coroutines.resume
import kotlin.coroutines.resumeWithException
import kotlin.time.Duration.Companion.seconds
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonObject
import okhttp3.Call
import okhttp3.Callback
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.Response

/**
 * An `api:` service: actions.js runs in QuickJS and calls `api.request` for credential-free, base-URL-bounded HTTPS
 * requests that the host authenticates, as iOS APIService.
 */
class APIService(
    val domain: String,
    val manifest: JsonObject,
    private val source: String,
    val authorization: APIServiceAuthorization,
    http: OkHttpClient,
) {
    internal val sourceVersion = java.security.MessageDigest.getInstance("SHA-256").digest(source.toByteArray()).joinToString("") { "%02x".format(it) }
    private val client = http.newBuilder().followRedirects(false).followSslRedirects(false).cookieJar(okhttp3.CookieJar.NO_COOKIES)
        .readTimeout(30, TimeUnit.SECONDS).callTimeout(45, TimeUnit.SECONDS).build()
    private val baseUrl = (manifest["baseUrl"] as? JsonPrimitive)?.contentOrNull?.toHttpUrlOrNull() ?: throw APIServiceError("The API service configuration is invalid.")
    private val definitions = (manifest["\$defs"] as? JsonObject).orEmpty()
    val actions: List<JsonObject> = (manifest["actions"] as? JsonArray).orEmpty().filterIsInstance<JsonObject>()

    fun action(id: String): JsonObject? = actions.firstOrNull { (it["id"] as? JsonPrimitive)?.contentOrNull == id }

    suspend fun invoke(actionId: String, args: JsonElement, approve: suspend (label: String, required: Boolean) -> Boolean): JsonElement {
        val name = "api:$domain:$actionId"
        val action = action(actionId) ?: throw OxFunctionError("unknown_action", "$name is not defined")
        val input = action["inputSchema"] ?: throw OxFunctionError("invalid_contract", "$name has no input schema")
        val output = action["outputSchema"] ?: throw OxFunctionError("invalid_contract", "$name has no output schema")
        val violations = JSONSchemaValidator.validate(args, input, definitions)
        if (violations.isNotEmpty()) throw OxFunctionError("invalid_input", "Invalid input for $name: ${JSONSchemaValidator.describe(violations)}")
        val requiresApproval = (action["requireApproval"] as? JsonPrimitive)?.booleanOrNull == true
        val requiresAuth = (action["requireAuth"] as? JsonPrimitive)?.booleanOrNull == true
        if (!approve((action["label"] as? JsonPrimitive)?.contentOrNull ?: actionId, requiresApproval)) {
            throw OxFunctionError("permission_denied", "The user did not allow $name, or its Action policy blocks it. No action was executed. Stop and do not retry unless the user asks")
        }
        if (requiresAuth && !authorization.isConfigured) throw OxFunctionError("authentication_required", "Set up authentication for this service before invoking it. Invoke api:$domain:configureCredentials.")
        val declared = JsonArray(actions.map { it["id"] ?: JsonNull })
        val script = "$INSTALLER\n$source\nreturn await __invokeAPI(${JsonPrimitive(actionId)}, $args, $declared);"
        var value: JsonElement = JsonNull
        var failure: String? = null
        JavaScript.run("ox-api-js", TIMEOUT, MEMORY) { engine ->
            engine.function("__oxValue") { values ->
                value = runCatching { Json.parseToJsonElement(values[0].toString()) }.getOrDefault(JsonNull)
                null
            }
            engine.function("__oxFail") { values ->
                failure = values[0].toString()
                null
            }
            engine.asyncFunction("__oxRequest") { values ->
                try {
                    val response = request(Json.parseToJsonElement(values[0].toString()), requiresAuth, requiresApproval)
                    buildJsonObject { put("value", response) }.toString()
                } catch (error: APIServiceError) {
                    buildJsonObject { putJsonObject("error") { put("message", error.message); put("authorizationRequired", error.authorizationRequired) } }.toString()
                }
            }
            engine.evaluate<Any?>(
                """
                await (async () => {
                  const __apiRequest = async args => {
                    const reply = JSON.parse(await __oxRequest(JSON.stringify(args)));
                    if (reply.error) throw new Error(reply.error.message);
                    return reply.value;
                  };
                  try {
                    const result = await (async () => { $script })();
                    __oxValue(JSON.stringify(result === undefined ? null : result));
                  } catch (error) {
                    __oxFail(String(error && error.message || error));
                  }
                })()
                """.trimIndent(),
                "api.js",
            )
        }
        failure?.let { throw OxFunctionError("api_failed", it) }
        val outputViolations = JSONSchemaValidator.validate(value, output, definitions)
        if (outputViolations.isNotEmpty()) throw OxFunctionError("invalid_output", "Invalid output from $name: ${JSONSchemaValidator.describe(outputViolations)}")
        OxLog.info("apiService.invoke.done", "service" to domain, "action" to actionId)
        return value
    }

    /** One bounded request under the base URL; mutations require an approval-gated action, as iOS APIService.request. */
    private suspend fun request(args: JsonElement, authenticated: Boolean, allowsMutation: Boolean): JsonElement {
        val raw = args as? JsonObject ?: throw APIServiceError("The API request is invalid.")
        val path = (raw["path"] as? JsonPrimitive)?.contentOrNull ?: throw APIServiceError("The API request is invalid.")
        val url = baseUrl.resolve(path)
        val basePath = baseUrl.encodedPath.let { if (it.endsWith("/")) it else "$it/" }
        if (url == null || url.scheme != baseUrl.scheme || url.host != baseUrl.host || url.port != baseUrl.port || url.username.isNotEmpty() ||
            url.fragment != null || url.pathSegments.contains("..") || !(url.encodedPath + "/").startsWith(basePath)) {
            throw APIServiceError("The API request destination is outside this service's base URL.")
        }
        val method = (raw["method"] as? JsonPrimitive)?.contentOrNull?.uppercase() ?: "GET"
        if (method !in setOf("GET", "HEAD", "POST", "PUT", "PATCH", "DELETE")) throw APIServiceError("The API request is invalid.")
        if (!allowsMutation && method !in setOf("GET", "HEAD")) throw APIServiceError("This capability must require approval before sending a mutation.")
        val destination = url.newBuilder().apply {
            (raw["query"] as? JsonObject)?.toSortedMap()?.forEach { (key, value) ->
                if (value !is JsonNull) addQueryParameter(key, (value as? JsonPrimitive)?.takeIf { it.isString }?.content ?: value.toString())
            }
        }.build()
        val builder = Request.Builder().url(destination).header("Accept", "application/json")
        (raw["headers"] as? JsonObject)?.let { headers ->
            val reserved = RESERVED_HEADERS + ((authorization.auth as? APIServiceAuth.ApiKey)?.takeIf { it.location == "header" }?.name?.lowercase()?.let(::setOf) ?: emptySet())
            val names = mutableSetOf<String>()
            headers.forEach { (name, value) ->
                val text = (value as? JsonPrimitive)?.takeIf { it.isString }?.content
                if (name.isEmpty() || name.any { it !in HEADER_CHARACTERS } || name.lowercase() in reserved || !names.add(name.lowercase()) ||
                    text == null || text.any { it.code < 32 && it.code != 9 || it.code == 127 }) {
                    throw APIServiceError("The API request is invalid.")
                }
                builder.header(name, text)
            }
        }
        val body = raw["json"]?.let {
            if (method in setOf("GET", "HEAD")) throw APIServiceError("The API request is invalid.")
            it.toString().toRequestBody(JSON_MEDIA)
        }
        builder.method(method, body ?: if (method in setOf("POST", "PUT", "PATCH")) ByteArray(0).toRequestBody(null) else null)
        var request = builder.build()
        if (authenticated) {
            authorization.refreshIfExpired(client)
            request = authorization.prepare(request)
        }
        val (status, data) = send(request)
        OxLog.info("apiService.request", "service" to domain, "method" to method, "status" to status, "bytes" to data.size)
        if (status == 401 && authenticated) {
            authorization.rejectCredential()
            throw APIServiceError("Set up authentication for this service before invoking it.", authorizationRequired = true)
        }
        if (status !in 200..299) throw APIServiceError("The API returned HTTP $status" + String(data.take(2048).toByteArray()).takeIf { it.isNotBlank() }?.let { ": $it" }.orEmpty())
        if (data.isEmpty()) return JsonNull
        return runCatching { Json.parseToJsonElement(String(data)) }.getOrElse { throw APIServiceError("The API returned an invalid response.") }
    }

    private suspend fun send(request: Request): Pair<Int, ByteArray> {
        val response = withContext(Dispatchers.IO) {
            suspendCancellableCoroutine<Response> { continuation ->
                val call = client.newCall(request)
                continuation.invokeOnCancellation { call.cancel() }
                call.enqueue(object : Callback {
                    override fun onFailure(call: Call, e: IOException) = continuation.resumeWithException(APIServiceError("Could not reach the API: ${e.message}"))
                    override fun onResponse(call: Call, response: Response) = continuation.resume(response)
                })
            }
        }
        return response.use {
            val source = it.body.source()
            val buffer = okio.Buffer()
            while (source.read(buffer, 64 * 1024) != -1L) if (buffer.size > MAX_BYTES) throw APIServiceError("The API response exceeded the size limit.")
            it.code to buffer.readByteArray()
        }
    }

    private companion object {
        val TIMEOUT = 30.seconds
        const val MEMORY = 64L * 1024 * 1024
        const val MAX_BYTES = 2_000_000L
        val JSON_MEDIA = "application/json".toMediaType()
        val HEADER_CHARACTERS = (('a'..'z') + ('A'..'Z') + ('0'..'9')).toSet() + "!#$%&'*+-.^_`|~".toSet()
        val RESERVED_HEADERS = setOf(
            "authorization", "proxy-authorization", "cookie", "set-cookie", "host", "content-type", "content-length", "transfer-encoding",
            "connection", "keep-alive", "te", "trailer", "upgrade", "proxy-connection", "accept-encoding", "www-authenticate", "proxy-authenticate",
        )

        /** The iOS API installer: actions register through window.ox.install and run with api.request. */
        val INSTALLER = """
            const __handlers = new Map();
            let __installed = false;
            let __context = Object.freeze({});
            const window = Object.freeze({ ox: Object.freeze({ install(install, ...extra) {
              if (typeof install !== 'function' || extra.length) throw new Error('window.ox.install takes only the installer');
              if (__installed) throw new Error('Invalid API installer');
              __installed = true;
              const action = (name, handler) => {
                if (typeof name !== 'string' || __handlers.has(name) || typeof handler?.invoke !== 'function') throw new Error('Invalid API action');
                __handlers.set(name, handler.invoke);
              };
              const request = args => __apiRequest(args);
              __context = Object.freeze({ secret: () => { throw new Error('Secrets are not available to API services on this device yet'); } });
              const api = new Proxy(Object.freeze({ action, request }), {
                get(target, name) {
                  if (name in target) return target[name];
                  throw new Error(`service installer does not provide ${'$'}{String(name)}`);
                }
              });
              const result = install(api);
              if (result?.then) throw new Error('API installer must be synchronous');
            } }) });
            const __invokeAPI = async (name, args, declared) => {
              if (!__installed || declared.length !== __handlers.size || declared.some(id => !__handlers.has(id))) throw new Error('API action registration mismatch');
              return await __handlers.get(name)(args, __context);
            };
        """.trimIndent()
    }
}

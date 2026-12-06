package ai.openox.ox.runtime.agent.llm.providers.githubcopilot

import ai.openox.ox.diagnostics.OxLog
import java.io.IOException
import kotlin.coroutines.resume
import kotlin.coroutines.resumeWithException
import kotlinx.coroutines.delay
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.doubleOrNull
import okhttp3.Call
import okhttp3.Callback
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.Response

@Serializable
data class GitHubCopilotTokens(val accessToken: String, val accountLabel: String? = null, val availableModelIDs: List<String>? = null)

class GitHubCopilotDeviceGrant(val deviceCode: String, val userCode: String, val verificationURL: String, val interval: Long, val expiresAt: Long)

class GitHubCopilotError(message: String) : IllegalStateException(message)

/** GitHub device authorization and Copilot model availability, as iOS GitHubCopilotOAuth. */
object GitHubCopilotOAuth {
    const val CLIENT_ID = "Ov23li8tweQw6odWQebz"
    const val API_VERSION = "2026-06-01"
    const val API_URL = "https://api.githubcopilot.com"

    private const val DEVICE_CODE_URL = "https://github.com/login/device/code"
    private const val ACCESS_TOKEN_URL = "https://github.com/login/oauth/access_token"
    private const val USER_URL = "https://api.github.com/user"
    private val JSON = "application/json".toMediaType()

    private val headers = mapOf("Accept" to "application/json", "User-Agent" to "Ox/Android", "X-GitHub-Api-Version" to API_VERSION)

    suspend fun requestDeviceGrant(http: OkHttpClient): GitHubCopilotDeviceGrant {
        val fields = post(http, DEVICE_CODE_URL, mapOf("client_id" to CLIENT_ID, "scope" to "read:user"))
        val deviceCode = fields.text("device_code")
        val userCode = fields.text("user_code")
        val verification = fields.text("verification_uri")
        if (deviceCode == null || userCode == null || verification == null) throw GitHubCopilotError("GitHub returned a malformed device authorization")
        val interval = maxOf(fields.number("interval") ?: 5.0, 1.0)
        val expires = fields.number("expires_in") ?: 900.0
        return GitHubCopilotDeviceGrant(deviceCode, userCode, verification, (interval * 1000).toLong(), System.currentTimeMillis() + (expires * 1000).toLong())
    }

    suspend fun poll(http: OkHttpClient, grant: GitHubCopilotDeviceGrant): GitHubCopilotTokens {
        var interval = grant.interval
        while (System.currentTimeMillis() < grant.expiresAt) {
            // The user is in the browser, and Android blocks background network access; retry until Ox returns.
            val fields = try {
                post(http, ACCESS_TOKEN_URL, mapOf(
                    "client_id" to CLIENT_ID, "device_code" to grant.deviceCode, "grant_type" to "urn:ietf:params:oauth:grant-type:device_code",
                ))
            } catch (_: IOException) {
                delay(interval)
                continue
            }
            fields.text("access_token")?.takeIf { it.isNotEmpty() }?.let { token ->
                val available = try {
                    availableModelIDs(http, token)
                } catch (error: GitHubCopilotError) {
                    OxLog.warning("githubCopilot.models.unavailable", "message" to error.message)
                    null
                }
                return GitHubCopilotTokens(token, accountLabel(http, token), available)
            }
            when (val error = fields.text("error")) {
                null, "authorization_pending" -> Unit
                "slow_down" -> interval += 5_000
                "access_denied" -> throw GitHubCopilotError("GitHub authorization was denied")
                "expired_token" -> throw GitHubCopilotError("GitHub device code expired")
                else -> throw GitHubCopilotError("GitHub authorization failed: $error")
            }
            delay(interval + 3_000)
        }
        throw GitHubCopilotError("GitHub device authorization timed out")
    }

    suspend fun availableModelIDs(http: OkHttpClient, accessToken: String): List<String> {
        val request = Request.Builder().url("$API_URL/models").apply {
            headers.forEach { (name, value) -> header(name, value) }
            header("Authorization", "Bearer $accessToken")
        }.build()
        val (status, body) = execute(http, request)
        if (status !in 200..299) {
            OxLog.error("githubCopilot.models.failed", "status" to status)
            throw GitHubCopilotError("GitHub Copilot could not load the models available to this account")
        }
        val models = (runCatching { Json.parseToJsonElement(body) }.getOrNull() as? JsonObject)?.get("data") as? JsonArray
            ?: throw GitHubCopilotError("GitHub Copilot returned a malformed model list")
        val parsed = models.filterIsInstance<JsonObject>().map { model ->
            val policy = (model["policy"] as? JsonObject)?.text("state")
            val tools = (((model["capabilities"] as? JsonObject)?.get("supports") as? JsonObject)?.get("tool_calls") as? JsonPrimitive)?.booleanOrNull
            val picker = (model["model_picker_enabled"] as? JsonPrimitive)?.booleanOrNull == true
            Triple(model.text("id").orEmpty(), picker && policy != "disabled" && tools != false, policy == "enabled" && tools != false)
        }
        val picker = parsed.filter { it.second }.map { it.first }
        val ids = picker.ifEmpty { parsed.filter { it.third }.map { it.first } }
        OxLog.info("githubCopilot.models", "available" to ids.size, "source" to if (picker.isNotEmpty()) "picker" else "policy")
        return ids
    }

    private suspend fun post(http: OkHttpClient, url: String, body: Map<String, String>): JsonObject {
        val request = Request.Builder().url(url)
            .header("Accept", "application/json")
            .header("User-Agent", "Ox/Android")
            .post(JsonObject(body.toSortedMap().mapValues { JsonPrimitive(it.value) }).toString().toRequestBody(JSON))
            .build()
        val (status, text) = execute(http, request)
        if (status !in 200..299) {
            OxLog.error("githubCopilot.post.failed", "status" to status, "path" to request.url.encodedPath)
            throw GitHubCopilotError("GitHub authorization HTTP $status")
        }
        return runCatching { Json.parseToJsonElement(text) as JsonObject }.getOrNull() ?: throw GitHubCopilotError("GitHub returned malformed authorization data")
    }

    private suspend fun accountLabel(http: OkHttpClient, accessToken: String): String? = runCatching {
        val request = Request.Builder().url(USER_URL)
            .header("Authorization", "Bearer $accessToken")
            .header("Accept", "application/vnd.github+json")
            .header("User-Agent", "Ox/Android")
            .build()
        val (status, text) = execute(http, request)
        if (status in 200..299) (Json.parseToJsonElement(text) as JsonObject).text("login") else null
    }.getOrNull()

    private suspend fun execute(http: OkHttpClient, request: Request): Pair<Int, String> {
        val response = suspendCancellableCoroutine<Response> { continuation ->
            val call = http.newCall(request)
            continuation.invokeOnCancellation { call.cancel() }
            call.enqueue(object : Callback {
                override fun onFailure(call: Call, e: IOException) = continuation.resumeWithException(e)
                override fun onResponse(call: Call, response: Response) = continuation.resume(response)
            })
        }
        return response.use { it.code to it.body.string() }
    }

    private fun JsonObject.text(key: String) = (this[key] as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull

    private fun JsonObject.number(key: String) = (this[key] as? JsonPrimitive)?.doubleOrNull
}

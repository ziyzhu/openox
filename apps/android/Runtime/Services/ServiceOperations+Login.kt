package ai.openox.ox.runtime.services

import ai.openox.ox.diagnostics.OxLog
import ai.openox.ox.runtime.services.web.BrowserPageState
import ai.openox.ox.runtime.vm.OxFunctionError
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.delay
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

internal suspend fun ServiceTools.loginResult(conversation: Int, service: ServiceDefinition, pageID: String): JsonObject {
    val observed = (0 until LOGIN_OBSERVATION_ATTEMPTS).firstNotNullOfOrNull { attempt ->
        try {
            observeLoginPage(conversation, service, pageID)
        } catch (error: CancellationException) {
            throw error
        } catch (error: OxFunctionError) {
            if (attempt == LOGIN_OBSERVATION_ATTEMPTS - 1) OxLog.info("Service.login.observationUnavailable", error, "domain" to service.domain)
            null
        }
    }
    return buildJsonObject {
        put("interaction", "automatic")
        put("authentication", "unverified")
        observed?.let { put("page", it) }
    }
}

private suspend fun ServiceTools.observeLoginPage(conversation: Int, service: ServiceDefinition, pageID: String): JsonObject {
    val generation = withTimeoutOrNull(LOGIN_READY_MS) {
        var ready = pages.generation(conversation, pageID)
        while (ready == null) {
            delay(LOGIN_POLL_MS)
            ready = pages.generation(conversation, pageID)
        }
        ready
    } ?: throw OxFunctionError("page_unavailable", "The login page did not finish loading")
    val frames = pages.frames(conversation, pageID)
    val main = frames.firstOrNull()
    val document = main?.takeIf { service.owns(it.host) }?.let { frame ->
        loginDocument(pages.evaluate(conversation, frame.id, BrowserPageState.script(null), LOGIN_SNAPSHOT_MS) as? JsonObject ?: JsonObject(emptyMap()))
    } ?: JsonNull
    if (pages.generation(conversation, pageID) != generation) throw OxFunctionError("frame_unavailable", "The login page navigated while it was observed")
    val known = catalog()
    val attached = attached(conversation)
    return buildJsonObject {
        put("pageID", pageID)
        put("navigationGeneration", generation)
        put("isLoading", false)
        put("frames", ai.openox.ox.runtime.services.web.frameMetadata(frames, known, attached))
        put("framesTruncated", false)
        put("document", document)
    }
}

private fun loginDocument(fields: JsonObject): JsonObject {
    fun list(key: String) = fields[key] as? JsonArray ?: JsonArray(emptyList())
    val headings = list("headings")
    val messages = list("messages")
    val controls = list("controls")
    return buildJsonObject {
        put("headings", JsonArray(headings.take(3)))
        put("messages", JsonArray(messages.take(3)))
        put("controls", JsonArray(controls.take(16).map { control ->
            JsonObject((control as? JsonObject).orEmpty().filterKeys { it in LOGIN_CONTROL_FIELDS })
        }))
        put("truncated", fields["truncated"] == JsonPrimitive(true) || controls.size > 16 || headings.size > 3 || messages.size > 3)
    }
}

suspend fun ServiceTools.loginState(conversation: Int, domain: String): String {
    val service = services.resolve(domain)
    val auth = access.check(service.domain, ai.openox.ox.runtime.services.web.ServiceAccess.AccessPolicy.Current, "refreshAuth") {
        if (!service.sessions) ai.openox.ox.runtime.services.web.ServiceAccess.Auth.NotRequired else {
            val known = invokeAction(conversation, service, debugFrame(conversation, service, null), ServiceDefinition.LIST_SESSIONS, JsonObject(emptyMap())) as? JsonArray
            ai.openox.ox.runtime.services.web.ServiceAccess.Auth.Observed((if (known.isNullOrEmpty()) Service.LoginState.SignedOut else Service.LoginState.SignedIn).raw)
        }
    }
    val state = (auth as? ai.openox.ox.runtime.services.web.ServiceAccess.Auth.Observed)?.loginState ?: Service.LoginState.NotRequired.raw
    OxLog.info("Service.auth", "domain" to service.domain, "state" to state)
    return state
}

private const val LOGIN_OBSERVATION_ATTEMPTS = 3
private const val LOGIN_READY_MS = 3_000L
private const val LOGIN_POLL_MS = 100L
private const val LOGIN_SNAPSHOT_MS = 2_000L
private val LOGIN_CONTROL_FIELDS = setOf("type", "label", "disabled", "invalid")

package ai.openox.ox.runtime.services.web

import ai.openox.ox.runtime.services.ServiceDefinition
import ai.openox.ox.runtime.vm.OxFunctionError
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull

/** listSessions/login rules and session descriptor validation, as iOS WebSessionContract. */
object WebSessionContract {
    const val LIST_ACTION = "listSessions"
    const val LOGIN_ACTION = "login"

    fun isEnabled(definition: ServiceDefinition): Boolean = definition.action(LIST_ACTION) != null && definition.action(LOGIN_ACTION) != null

    /** A session descriptor's URL, required to be public HTTPS inside the service domain. */
    fun destination(value: JsonElement, domain: String): String {
        val fields = value as? JsonObject
        val keys = fields?.keys.orEmpty()
        val strings = listOf("id", "label", "url").map { (fields?.get(it) as? JsonPrimitive)?.takeIf { p -> p.isString }?.contentOrNull }
        if (fields == null || keys != setOf("id", "label", "url") || strings.any { it.isNullOrEmpty() }) {
            throw OxFunctionError("invalid_arguments", "Invalid session descriptor; copy a session returned by listSessions")
        }
        return destination(strings[2]!!, domain)
    }

    fun destination(text: String, domain: String): String {
        val url = text.toHttpUrlOrNull()
        if (url == null || !url.isHttps || url.username.isNotEmpty() || url.password.isNotEmpty() || !(url.host == domain || url.host.endsWith(".$domain"))) {
            throw OxFunctionError("invalid_arguments", "Execution URL must be a public HTTPS destination within the service domain")
        }
        return text
    }

    /** Checks a listSessions result: an array of valid descriptors with unique IDs. */
    fun validateSessions(value: JsonElement, domain: String) {
        val sessions = value as? JsonArray ?: throw OxFunctionError("invalid_result", "listSessions must return an array")
        val ids = mutableSetOf<String>()
        sessions.forEach { session ->
            destination(session, domain)
            if (!ids.add(((session as JsonObject)["id"] as JsonPrimitive).content)) throw OxFunctionError("invalid_result", "listSessions returned duplicate session identifiers")
        }
    }
}

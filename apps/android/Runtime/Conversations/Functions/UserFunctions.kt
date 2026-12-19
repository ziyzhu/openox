package ai.openox.ox.runtime.conversations

import ai.openox.ox.diagnostics.OxLog
import ai.openox.ox.runtime.LocalHost.FollowIntent
import ai.openox.ox.runtime.credentials.Secret
import ai.openox.ox.runtime.vm.OxFunctionError
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull

internal class UserFunctions(
    private val ask: suspend (conversation: Int, body: String, options: List<String>) -> String?,
    private val form: suspend (conversation: Int, form: UserInputForm) -> String?,
    private val secrets: Secret,
    private val follow: suspend (conversation: Int, intents: List<FollowIntent>) -> Unit,
    private val progress: suspend (conversation: Int, message: String) -> Unit,
) {
    suspend fun call(conversation: Int, name: String, arguments: JsonObject): JsonElement = when (name) {
        "ox.user.choose" -> choose(conversation, arguments)
        "ox.user.input" -> {
            val request = UserInputForm.parse(arguments.text("body").orEmpty(), arguments["fields"], arguments["link"], secrets)
            val answer = form(conversation, request)
            val values = answer?.let(request::values)
            if (values == null) {
                OxLog.info("conversation.inputUser", "conversation" to conversation, "fields" to request.fields.size, "outcome" to "cancelled")
                throw OxFunctionError("cancelled", "ox.user.input: the user cancelled. Stop. Do not reopen the form unless the user asks.")
            }
            request.resolve(values, secrets, conversation)
        }
        "ox.user.follow" -> {
            val intents = parseIntents(arguments["intents"])
            follow(conversation, intents)
            OxLog.info("conversation.follow", "conversation" to conversation, "count" to intents.size)
            JsonNull
        }
        "ox.user.progress" -> {
            val message = arguments.text("message")?.trim().orEmpty()
            if (message.isEmpty() || message.length > MAX_TEXT) throw OxFunctionError("invalid_arguments", "ox.user.progress: message must contain 1-2000 characters")
            progress(conversation, message)
            OxLog.info("conversation.reportProgress", "conversation" to conversation, "chars" to message.length)
            JsonNull
        }
        else -> throw OxFunctionError("unavailable", "$name is not available on this device yet")
    }

    private suspend fun choose(conversation: Int, arguments: JsonObject): JsonElement {
        val body = arguments.text("body")?.takeIf { it.isNotBlank() && it.length <= MAX_TEXT }
            ?: throw OxFunctionError("invalid_arguments", "ox.user.choose: body must contain 1-2000 characters")
        val options = (arguments["options"] as? JsonArray).orEmpty().map { (it as? JsonPrimitive)?.takeIf { value -> value.isString }?.contentOrNull.orEmpty() }
        if (options.size !in 2..4 || options.any { it.isEmpty() || it.length > MAX_LABEL } || options.toSet().size != options.size) {
            throw OxFunctionError("invalid_arguments", "ox.user.choose: options must contain 2-4 unique labels")
        }
        val answer = ask(conversation, body, options)
            ?: throw OxFunctionError("cancelled", "ox.user.choose: the user stopped before answering. Stop. Do not reopen the choice unless the user asks.")
        return JsonPrimitive(answer)
    }

    private fun parseIntents(value: JsonElement?): List<FollowIntent> {
        val entries = value as? JsonArray
        if (entries == null || entries.size > 2) throw OxFunctionError("invalid_arguments", "ox.user.follow: provide at most 2 intents")
        val intents = entries.map { entry ->
            val fields = entry as? JsonObject ?: throw OxFunctionError("invalid_arguments", "ox.user.follow: each intent must be an object")
            if ((fields.text("kind") ?: "send") != "send") throw OxFunctionError("invalid_arguments", "ox.user.follow: unsupported intent kind")
            val label = fields.text("label")?.trim().orEmpty()
            val message = fields.text("message")?.trim().orEmpty()
            if (label.isEmpty() || label.length > MAX_LABEL || message.isEmpty() || message.length > MAX_MESSAGE) {
                throw OxFunctionError("invalid_arguments", "ox.user.follow: send needs a short label and message")
            }
            FollowIntent(label, message)
        }
        if (intents.map { it.label.lowercase() }.toSet().size != intents.size) throw OxFunctionError("invalid_arguments", "ox.user.follow: intents must be unique")
        return intents
    }

    private fun JsonObject.text(key: String): String? = (this[key] as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull

    private companion object {
        const val MAX_TEXT = 2_000
        const val MAX_LABEL = 80
        const val MAX_MESSAGE = 1_000
    }
}

package ai.openox.ox.runtime.conversations

import ai.openox.ox.android.remote.HostError
import ai.openox.ox.diagnostics.OxLog
import ai.openox.ox.runtime.LocalHost
import ai.openox.ox.runtime.LocalHost.Companion.INVALID_PARAMS
import ai.openox.ox.runtime.LocalHost.Prompt
import ai.openox.ox.runtime.LocalHost.Session
import ai.openox.ox.platform.models.L10n
import ai.openox.ox.runtime.LocalHost.Companion.CANCELLED
import ai.openox.ox.runtime.modelproviders.ProviderEntry
import ai.openox.ox.runtime.services.ActionApproval
import ai.openox.ox.runtime.services.ActionPolicy
import android.content.Context
import java.util.UUID
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

internal suspend fun LocalHost.respond(session: Session, params: JsonObject, fromApp: Boolean = false): JsonElement {
    val prompt = session.prompt?.takeIf { it.id == params.text("promptId") } ?: throw HostError.Rpc(INVALID_PARAMS, "pending prompt not found; inspect the conversation before responding")
    val answer = params.text("answer").orEmpty()
    if (prompt.form?.isSensitive == true && !fromApp) throw HostError.Rpc(INVALID_PARAMS, "enter credentials in Ox, not through conversation responses")
    if (!prompt.accepts(answer)) throw HostError.Rpc(INVALID_PARAMS, "provide one of the prompt options or an allowed custom answer")
    prompt.answer.complete(answer)
    OxLog.info("localHost.prompt.answered", "conversation" to session.number, "option" to prompt.options.indexOf(answer))
    return buildJsonObject {
        put("conversationId", identifier(session.number))
        put("promptId", prompt.id)
    }
}

/** Applies the Action's policy and, when it asks, presents Approve, Always allow and Deny, like iOS ConversationInteractionGate.requireApproval. */
internal suspend fun LocalHost.requireApproval(
    conversation: Int,
    action: String,
    args: JsonElement? = null,
    purpose: String? = null,
    prompt: String? = null,
    defaultPolicy: ActionPolicy? = null,
) = approvals.require(action, defaultPolicy, args, purpose, prompt) { request ->
    ask(conversation, request.prompt, request.options, allowsCustomAnswer = false, approval = true)
}

/** Boolean form for callers that report their own denial. Blocked and stopped answers count as denied. */
internal suspend fun LocalHost.approves(conversation: Int, action: String, prompt: String? = null, args: JsonElement? = null, defaultPolicy: ActionPolicy? = null): Boolean =
    approvals.request(action, defaultPolicy, args, prompt = prompt) { request -> ask(conversation, request.prompt, request.options, allowsCustomAnswer = false, approval = true) } ==
        ActionApproval.Outcome.Approved

internal suspend fun LocalHost.ask(conversation: Int, text: String, options: List<String>, allowsCustomAnswer: Boolean, form: UserInputForm? = null, approval: Boolean = false): String? {
    val prompt = Prompt(UUID.randomUUID().toString().uppercase(), text, CompletableDeferred(), options, allowsCustomAnswer, form, approval)
    withContext(serial) {
        val session = sessions[conversation] ?: return@withContext null
        session.prompt = prompt
        session
    } ?: return null
    OxLog.info("localHost.prompt.asked", "conversation" to conversation, "options" to options.size, "custom" to allowsCustomAnswer)
    return try {
        prompt.answer.await()
    } finally {
        withContext(NonCancellable + serial) { sessions[conversation]?.let { if (it.prompt === prompt) it.prompt = null } }
    }
}

/** Presents the provider key form iOS shows from ProviderAuthenticationView and returns the entered key, or null when cancelled. */
internal suspend fun LocalHost.providerCredential(conversation: Int, entry: ProviderEntry): String? {
    val name = entry.definition.name.removeSuffix(" API").replace(" API ·", " ·")
    val label = L10n.string(if (entry.custom) "Bearer token" else "API key")
    val form = UserInputForm(
        entry.definition.name,
        listOf(UserInputField("key", "$name ${label.lowercase()}", null, UserInputField.Storage.Credential)),
        entry.website?.let { it to L10n.string("Get API Key") },
    )
    val answer = ask(conversation, form.body, listOf(CANCELLED), allowsCustomAnswer = false, form = form)?.takeIf { it != CANCELLED } ?: return null
    return form.values(answer)?.get("key")
}

/** The API service credential form (username and password for Basic, otherwise one secret), answerable only in the app. */
internal suspend fun LocalHost.apiCredential(conversation: Int, title: String, needsUsername: Boolean): Pair<String, String?>? {
    val fields = buildList {
        if (needsUsername) add(UserInputField("username", L10n.string("Username"), null, UserInputField.Storage.Credential))
        add(UserInputField("secret", L10n.string(if (needsUsername) "Password" else "API key"), null, UserInputField.Storage.Credential))
    }
    val form = UserInputForm(title, fields, null)
    val answer = ask(conversation, form.body, listOf(CANCELLED), allowsCustomAnswer = false, form = form)?.takeIf { it != CANCELLED } ?: return null
    val values = form.values(answer) ?: return null
    return values.getValue("secret") to values["username"]
}

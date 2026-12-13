package ai.openox.ox.runtime.services

import ai.openox.ox.diagnostics.OxLog
import ai.openox.ox.platform.models.L10n
import ai.openox.ox.runtime.vm.Actions
import ai.openox.ox.runtime.vm.OxFunctionError
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject

data class PermissionPresentation(val title: String, val purpose: String? = null, val disclosure: String? = null, val arguments: String? = null) {
    val message: String? get() = listOfNotNull(purpose.nonempty(), disclosure.nonempty()).joinToString("\n").ifEmpty { null }
    val prompt: String get() = listOfNotNull(title, message).joinToString("\n")

    companion object {
        fun fromPrompt(prompt: String): PermissionPresentation {
            val lines = prompt.split('\n').map { it.trim() }.filter { it.isNotEmpty() }
            return PermissionPresentation(lines.firstOrNull() ?: prompt, lines.drop(1).joinToString("\n").nonempty())
        }

        private fun String?.nonempty() = this?.trim()?.takeIf { it.isNotEmpty() }
    }
}

/** Resolves an Action's policy and, when it asks, presents Approve, Always allow and Deny like iOS. */
class ActionApproval(
    private val policies: ActionPolicies,
    private val serviceLabel: (action: String) -> String? = { null },
    private val serviceDefault: (action: String) -> ActionPolicy? = { null },
) {
    enum class Outcome { Approved, Denied, Blocked, Stopped }

    class Request(val action: String, val presentation: PermissionPresentation) {
        val approve = L10n.string("Approve")
        val alwaysApprove = L10n.string("Always allow")
        val deny = L10n.string("Deny")
        val prompt: String get() = presentation.prompt
        val options: List<String> get() = listOf(approve, alwaysApprove, deny)
    }

    fun defaultPolicy(action: String): ActionPolicy {
        if (action.startsWith("${Actions.serviceAttach}:")) return Actions.defaultPolicy(Actions.serviceAttach)
        if (action in Actions.builtIn) return Actions.defaultPolicy(action)
        return serviceDefault(action) ?: ActionPolicy.Ask
    }

    fun policy(action: String, actionDefault: ActionPolicy? = null): ActionPolicy = policies.policy(action, actionDefault ?: defaultPolicy(action))

    suspend fun request(
        action: String,
        defaultPolicy: ActionPolicy? = null,
        args: JsonElement? = null,
        purpose: String? = null,
        prompt: String? = null,
        choose: suspend (Request) -> String?,
    ): Outcome {
        when (if (ai.openox.ox.runtime.services.web.BrowserFunctionCatalog.action(named = action) == null) policy(action, defaultPolicy) else ActionPolicy.Allow) {
            ActionPolicy.Allow -> {
                OxLog.info("actionApproval.allow", "action" to action)
                return Outcome.Approved
            }
            ActionPolicy.Block -> {
                OxLog.info("actionApproval.block", "action" to action)
                return Outcome.Blocked
            }
            ActionPolicy.Ask -> Unit
        }
        val override = prompt?.let(PermissionPresentation::fromPrompt)
        var disclosure = override?.message
        if (override == null && action == Actions.appLogs) {
            disclosure = L10n.string("Logs may include private data from other conversations and Profiles and become available to the current model. Always allow applies to all app logs.")
        } else if (override == null && Actions.browserSiteOf(action) != null) {
            disclosure = L10n.string("Browser can read and act on this site, including logged-in data, and share it with the model. Approve trusts it for this conversation.")
        }
        val request = Request(action, PermissionPresentation(override?.title ?: label(action), purpose, disclosure, arguments(args)))
        val answer = choose(request) ?: return Outcome.Stopped
        OxLog.info("actionApproval.answer", "action" to action, "answer" to answer)
        return when (answer) {
            request.alwaysApprove -> if (policies.setPolicy(ActionPolicy.Allow, action)) Outcome.Approved else Outcome.Denied
            request.approve -> Outcome.Approved
            else -> Outcome.Denied
        }
    }

    suspend fun require(
        action: String,
        defaultPolicy: ActionPolicy? = null,
        args: JsonElement? = null,
        purpose: String? = null,
        prompt: String? = null,
        choose: suspend (Request) -> String?,
    ) {
        when (request(action, defaultPolicy, args, purpose, prompt, choose)) {
            Outcome.Approved -> Unit
            Outcome.Denied -> throw OxFunctionError("permission_denied", "$action: the user declined. Stop. Do not repeat the action unless the user asks.")
            Outcome.Blocked -> throw OxFunctionError("permission_denied", "$action: the user blocked this Action in Settings. Do not bypass the policy. Ask the user to change it in Settings only if they want to allow this action.")
            Outcome.Stopped -> throw OxFunctionError("cancelled", "$action: the user stopped before answering. Stop. Do not reopen the request unless the user asks.")
        }
    }

    private fun label(action: String): String {
        Actions.label(action)?.let { return title(it) }
        return serviceLabel(action) ?: action
    }

    private fun title(label: String): String {
        val separator = label.indexOf(':').takeIf { it >= 0 } ?: return label
        return "${label.substring(0, separator).trim()} - ${label.substring(separator + 1).trim()}"
    }

    private fun arguments(args: JsonElement?): String? = when {
        args == null || args is JsonNull -> null
        args is JsonObject && args.isEmpty() -> null
        args is JsonArray && args.isEmpty() -> null
        else -> PRETTY.encodeToString(JsonElement.serializer(), sorted(args))
    }

    private fun sorted(value: JsonElement): JsonElement = when (value) {
        is JsonObject -> JsonObject(value.toSortedMap().mapValues { sorted(it.value) })
        is JsonArray -> JsonArray(value.map(::sorted))
        else -> value
    }

    private companion object {
        val PRETTY = Json { prettyPrint = true }
    }
}

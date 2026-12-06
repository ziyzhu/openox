package ai.openox.ox.runtime.services.web

import ai.openox.ox.platform.models.JSONSchemaValidator
import ai.openox.ox.runtime.services.ServiceDefinition
import ai.openox.ox.runtime.services.string
import ai.openox.ox.runtime.vm.OxFunctionError
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject

/** The standard website conversation action: input validation and which operations need approval, as iOS WebConversationContract. */
object WebConversationContract {
    const val ACTION_ID = "conversation"

    fun validateInput(args: JsonElement, service: ServiceDefinition) {
        val schema = service.action(ACTION_ID)?.get("inputSchema") ?: throw OxFunctionError("unknown_action", "${service.qualified(ACTION_ID)} is not defined")
        val definitions = (service.manifest["\$defs"] as? JsonObject).orEmpty()
        val violations = JSONSchemaValidator.validate(args, schema, definitions)
        if (violations.isNotEmpty()) throw OxFunctionError("invalid_arguments", "${service.qualified(ACTION_ID)}: ${JSONSchemaValidator.describe(violations)}")
    }

    /** Only submissions are consequential; reads and cancellations of an existing submission run without approval. */
    fun requiresApproval(args: JsonElement): Boolean = (args as? JsonObject)?.string("operation") == "submit"
}

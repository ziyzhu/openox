package ai.openox.ox.runtime.services

import ai.openox.ox.diagnostics.OxLog
import ai.openox.ox.platform.models.JSONSchemaValidator
import ai.openox.ox.runtime.services.native.NativePermissionState
import ai.openox.ox.runtime.services.native.NativeServiceOperations
import ai.openox.ox.runtime.vm.OxFunctionError
import android.content.Context
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull

class IOSService(private val context: Context, private val service: NativeServiceOperations.Service) {
    val requiresPermission: Boolean get() = service.permission != null

    fun permissionState(): NativePermissionState? = service.permission?.state(context)

    fun checkAccess(): Service.Auth = when (permissionState()) {
        NativePermissionState.Granted -> Service.Auth.Authorized
        NativePermissionState.Denied -> Service.Auth.NotAuthorized
        NativePermissionState.NotDetermined -> Service.Auth.AuthorizationRequired
        null -> Service.Auth.NotRequired
    }

    suspend fun updatePermission(): NativePermissionState? {
        val permission = service.permission ?: return null
        val state = permission.request(context)
        OxLog.info("IOSService.permission", "permission" to permission.raw, "state" to state.name)
        return state
    }

    suspend fun invoke(
        actionID: String,
        args: JsonObject,
        approve: suspend (name: String, label: String, required: Boolean) -> Boolean,
        nativeInvocation: suspend (actionID: String, args: JsonObject) -> JsonElement,
    ): JsonElement {
        val name = "${service.domain}:$actionID"
        val action = service.action(actionID) ?: throw OxFunctionError("unknown_action", "$name is not an action of this service")
        val inputSchema = action["inputSchema"] ?: throw OxFunctionError("unknown_action", "unknown action \"$name\"")
        val outputSchema = action["outputSchema"] ?: throw OxFunctionError("unknown_action", "unknown action \"$name\"")
        val definitions = (service.manifest["\$defs"] as? JsonObject).orEmpty()
        val inputViolations = JSONSchemaValidator.validate(args, inputSchema, definitions)
        if (inputViolations.isNotEmpty()) throw OxFunctionError("invalid_input", "action \"$name\" input is invalid: ${JSONSchemaValidator.describe(inputViolations)}")
        val label = (action["label"] as? JsonPrimitive)?.contentOrNull ?: actionID
        val allow = approve(name, label, (action["requireApproval"] as? JsonPrimitive)?.content == "true")
        OxLog.info("IOSService.invoke.approval", "name" to name, "allow" to allow)
        if (!allow) throw OxFunctionError("permission_denied", "The user did not allow ${service.name} - $label. Stop and do not retry unless the user asks")
        val value = nativeInvocation(actionID, args)
        val outputViolations = if (outputSchema is JsonNull) emptyList() else JSONSchemaValidator.validate(value, outputSchema, definitions)
        if (outputViolations.isNotEmpty()) throw OxFunctionError("invalid_output", "action \"$name\" returned invalid output: ${JSONSchemaValidator.describe(outputViolations)}")
        return value
    }
}

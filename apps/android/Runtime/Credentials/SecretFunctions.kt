package ai.openox.ox.runtime.credentials

import ai.openox.ox.diagnostics.OxLog
import ai.openox.ox.runtime.vm.OxFunctionError
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.add
import kotlinx.serialization.json.addJsonObject
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonArray

internal class SecretFunctions(
    private val secrets: Secret,
    private val ask: suspend (conversation: Int, prompt: String, options: List<String>) -> String?,
    private val redact: (conversation: Int, values: Collection<String>) -> Unit,
) {
    suspend fun call(conversation: Int, name: String, arguments: JsonObject): JsonElement = try {
        when (name) {
            "ox.secret.list" -> buildJsonArray {
                secrets.entries().forEach { entry ->
                    val fields = secrets.fields(entry.key)
                    addJsonObject {
                        put("key", entry.key)
                        put("displayName", entry.displayName)
                        putJsonArray("fields") { fields?.keys?.sorted()?.forEach { add(it) } }
                        put("available", fields != null)
                        put("type", entry.type?.raw)
                        put("serviceID", entry.serviceID)
                    }
                }
            }
            "ox.secret.add" -> {
                val key = arguments.text("key") ?: throw SecretError("Secret key is required")
                Secret.validateKey(key)
                if (key.startsWith("ox.")) throw SecretError("Secret key is reserved")
                val type = SecretType.named(arguments.text("type")) ?: throw SecretError("Secret type must be account, apiKey, or token")
                val serviceID = arguments.text("serviceID")
                if (serviceID != null && (serviceID.isEmpty() || serviceID.length > 300)) throw SecretError("Invalid secret serviceID")
                val values = when (val value = arguments["value"]) {
                    null -> throw SecretError("ox.secret.add saves a value; collect user input with ox.user.input")
                    is JsonPrimitive -> if (value.isString && type.fields.size == 1) mapOf(type.fields[0] to value.content) else throw SecretError("Secret value must be a string or an object of ${type.raw} fields")
                    is JsonObject -> value.mapValues { (_, field) -> (field as? JsonPrimitive)?.takeIf { it.isString }?.content ?: throw SecretError("Secret value fields must be strings") }
                    else -> throw SecretError("Secret value must be a string or an object of ${type.raw} fields")
                }
                secrets.setTyped(key, type, serviceID, values)
                redact(conversation, values.values)
                OxLog.info("secret.add", "key" to key, "type" to type.raw, "serviceID" to (serviceID ?: "none"))
                status(key, "saved")
            }
            "ox.secret.delete" -> {
                val key = arguments.text("key")?.takeIf { candidate -> secrets.entries().any { it.key == candidate } } ?: throw SecretError("Secret entry was not found")
                val answer = ask(conversation, "Delete secret $key? Connections using it will need to be set up again.", listOf(DELETE, CANCEL))
                if (answer == DELETE) {
                    secrets.delete(key)
                    OxLog.info("secret.delete", "key" to key)
                    status(key, "deleted")
                } else {
                    status(key, "cancelled")
                }
            }
            else -> throw OxFunctionError("unavailable", "$name is not available on this device yet")
        }
    } catch (error: SecretError) {
        throw OxFunctionError("invalid_arguments", error.message ?: "The secret operation failed")
    }

    private fun status(key: String, status: String) = buildJsonObject {
        put("key", key)
        put("status", status)
    }

    private fun JsonObject.text(key: String): String? = (this[key] as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull

    private companion object {
        const val DELETE = "Delete"
        const val CANCEL = "Cancel"
    }
}

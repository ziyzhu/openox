package ai.openox.ox.runtime.conversations

import ai.openox.ox.diagnostics.OxLog
import ai.openox.ox.runtime.credentials.Secret
import ai.openox.ox.runtime.credentials.SecretInputs
import ai.openox.ox.runtime.credentials.SecretType
import ai.openox.ox.runtime.vm.OxFunctionError
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.put

class UserInputField(val name: String, val label: String, val prefill: String?, val storage: Storage) {
    sealed interface Storage {
        data object Plain : Storage
        data class OneTime(val serviceID: String) : Storage
        data class Saved(val key: String, val serviceID: String) : Storage
        /** A credential the Host keeps for its own use, such as a model provider key; never returned to JavaScript. */
        data object Credential : Storage
    }
}

class UserInputForm(val body: String, val fields: List<UserInputField>, val link: Pair<String, String>?) {
    val isSensitive: Boolean get() = fields.any { it.storage !is UserInputField.Storage.Plain }

    fun values(answer: String): Map<String, String>? {
        val parsed = runCatching { Json.parseToJsonElement(answer) as? JsonObject }.getOrNull() ?: return null
        val values = parsed.mapValues { (_, value) -> (value as? JsonPrimitive)?.takeIf { it.isString }?.content ?: return null }
        return values.takeIf { complete(it) }
    }

    fun complete(values: Map<String, String>): Boolean = fields.all { field ->
        val value = values[field.name].orEmpty()
        value.isNotBlank() && '\n' !in value && '\r' !in value
    } && values.keys == fields.map { it.name }.toSet()

    fun resolve(values: Map<String, String>, secrets: Secret, scope: Int): JsonElement {
        if (!complete(values)) throw OxFunctionError("invalid_arguments", "ox.user.input: every field is required")
        fields.filter { it.storage is UserInputField.Storage.Saved }.groupBy { (it.storage as UserInputField.Storage.Saved).key }.forEach { (key, group) ->
            val serviceID = (group.first().storage as UserInputField.Storage.Saved).serviceID
            val entries = group.associate { it.name to values.getValue(it.name) }
            val type = SecretType.matching(entries.keys) ?: throw OxFunctionError("invalid_arguments", "Secret fields do not match a secret type")
            secrets.setTyped(key, type, serviceID, entries)
        }
        OxLog.info("userInput.resolve", "fields" to fields.size, "secrets" to fields.count { it.storage is UserInputField.Storage.Saved })
        return buildJsonObject {
            fields.forEach { field ->
                when (val storage = field.storage) {
                    UserInputField.Storage.Plain -> put(field.name, values.getValue(field.name))
                    is UserInputField.Storage.Saved -> put(field.name, buildJsonObject {
                        put("\$secret", storage.key)
                        put("field", field.name)
                    })
                    is UserInputField.Storage.OneTime -> put(field.name, buildJsonObject {
                        put("\$secret", SecretInputs.add(values.getValue(field.name), storage.serviceID, scope))
                    })
                    UserInputField.Storage.Credential -> throw OxFunctionError("invalid_arguments", "Credential fields are resolved by the Host")
                }
            }
        }
    }

    companion object {
        private val NAME = Regex("^[A-Za-z][A-Za-z0-9_]{0,39}$")

        fun parse(body: String, value: JsonElement?, link: JsonElement?, secrets: Secret): UserInputForm {
            if (body.isBlank() || body.length > 2_000) throw OxFunctionError("invalid_arguments", "ox.user.input: body must contain 1-2000 characters")
            val items = value as? JsonArray
            if (items == null || items.size !in 1..6) throw OxFunctionError("invalid_arguments", "ox.user.input: fields must contain 1-6 items")
            val fields = items.map { field(it, secrets) }
            if (fields.map { it.name }.toSet().size != fields.size) throw OxFunctionError("invalid_arguments", "ox.user.input: field names must be unique")
            fields.filter { it.storage is UserInputField.Storage.Saved }.groupBy { (it.storage as UserInputField.Storage.Saved).key }.forEach { (key, group) ->
                if (SecretType.matching(group.map { it.name }) == null) {
                    throw OxFunctionError("invalid_arguments", "ox.user.input: fields for secret $key must be named token, apiKey, or username and password")
                }
            }
            return UserInputForm(body, fields, link(link))
        }

        private fun field(item: JsonElement, secrets: Secret): UserInputField {
            val fields = item as? JsonObject
            val name = fields?.text("name")
            val label = fields?.text("label")
            if (name == null || !NAME.matches(name) || label == null || label.length !in 1..80) {
                throw OxFunctionError("invalid_arguments", "ox.user.input: each field needs a name and a 1-80 character label")
            }
            val serviceID = fields.text("serviceID")
            if (serviceID != null && (serviceID.isEmpty() || serviceID.length > 300)) throw OxFunctionError("invalid_arguments", "ox.user.input: invalid serviceID for $name")
            val key = fields.text("secret")
            val storage = when {
                key != null -> {
                    runCatching { Secret.validateKey(key) }.getOrElse { throw OxFunctionError("invalid_arguments", it.message ?: "Invalid secret key") }
                    if (key.startsWith("ox.")) throw OxFunctionError("invalid_arguments", "Secret key is reserved")
                    val owner = secrets.entries().firstOrNull { it.key == key }?.serviceID
                    when {
                        owner != null && serviceID != null && owner != serviceID -> throw OxFunctionError("invalid_arguments", "ox.user.input: secret $key belongs to another service")
                        owner != null -> UserInputField.Storage.Saved(key, owner)
                        serviceID != null -> UserInputField.Storage.Saved(key, serviceID)
                        else -> throw OxFunctionError("invalid_arguments", "ox.user.input: new secret $key needs the serviceID allowed to read it")
                    }
                }
                (fields["sensitive"] as? JsonPrimitive)?.booleanOrNull == true ->
                    UserInputField.Storage.OneTime(serviceID ?: throw OxFunctionError("invalid_arguments", "ox.user.input: sensitive field $name needs the serviceID allowed to read it"))
                else -> UserInputField.Storage.Plain
            }
            fields.text("kind")?.let { if (it !in setOf("text", "secure", "code")) throw OxFunctionError("invalid_arguments", "ox.user.input: kind must be text, secure, or code") }
            fields.text("contentType")?.let {
                if (it !in setOf("username", "password", "oneTimeCode")) throw OxFunctionError("invalid_arguments", "ox.user.input: contentType must be username, password, or oneTimeCode")
            }
            return UserInputField(name, label, fields.text("prefill"), storage)
        }

        private fun link(value: JsonElement?): Pair<String, String>? {
            if (value == null || value is kotlinx.serialization.json.JsonNull) return null
            val fields = value as? JsonObject
            val url = fields?.text("url")?.takeIf { runCatching { java.net.URI(it) }.getOrNull()?.let { uri -> uri.scheme.equals("https", true) && uri.host != null } == true }
            val label = fields?.text("label")?.takeIf { it.length in 1..40 }
            if (url == null || label == null) throw OxFunctionError("invalid_arguments", "ox.user.input: link needs an https url and a 1-40 character label")
            return url to label
        }

        private fun JsonObject.text(key: String): String? = (this[key] as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull
    }
}

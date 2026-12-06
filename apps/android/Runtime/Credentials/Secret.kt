package ai.openox.ox.runtime.credentials

import ai.openox.ox.diagnostics.OxLog
import android.content.Context
import java.io.File
import java.text.Normalizer
import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull

@Serializable
enum class SecretType(val fields: List<String>) {
    @SerialName("account") Account(listOf("username", "password")),
    @SerialName("apiKey") ApiKey(listOf("apiKey")),
    @SerialName("token") Token(listOf("token"));

    val raw: String get() = when (this) {
        Account -> "account"
        ApiKey -> "apiKey"
        Token -> "token"
    }

    companion object {
        fun named(raw: String?): SecretType? = entries.firstOrNull { it.raw == raw }
        fun matching(names: Collection<String>): SecretType? = entries.firstOrNull { it.fields.toSet() == names.toSet() }
    }
}

@Serializable
data class SecretEntry(
    val key: String,
    val displayName: String,
    val origin: JsonObject = JsonObject(mapOf("named" to JsonObject(emptyMap()))),
    val usePolicy: String = "reusable",
    val type: SecretType? = null,
    val serviceID: String? = null,
)

@Serializable
data class SecretIndex(val version: Int = 1, val entries: List<SecretEntry> = emptyList()) {
    fun validate() {
        if (version != 1 || entries.map { it.key }.toSet().size != entries.size) throw IllegalStateException("Secret metadata is incompatible")
        entries.forEach {
            Secret.validateKey(it.key)
            Secret.validateDisplayName(it.displayName)
        }
    }
}

class SecretError(message: String) : Exception(message)

class Secret(context: Context, private val indexFile: File) {
    private val values = ProviderKeys(context, "secrets")
    private val json = Json {
        prettyPrint = true
        ignoreUnknownKeys = true
        encodeDefaults = true
        explicitNulls = false
    }

    @Synchronized
    fun entries(): List<SecretEntry> = index().entries.filter { "generatedFor" !in it.origin || (it.origin["generatedFor"] as? kotlinx.serialization.json.JsonArray)?.firstOrNull()?.let { kind -> (kind as? JsonPrimitive)?.contentOrNull } != "provider" }

    @Synchronized
    fun fields(key: String): Map<String, String>? {
        index().entries.firstOrNull { it.key == key } ?: return null
        val stored = values.read("secret:$key") ?: return null
        val parsed = runCatching { Json.parseToJsonElement(stored) as JsonObject }.getOrNull() ?: throw SecretError("Secret metadata is unavailable")
        return parsed.mapValues { (_, value) -> (value as? JsonPrimitive)?.contentOrNull ?: throw SecretError("Secret metadata is unavailable") }
    }

    @Synchronized
    fun setTyped(key: String, type: SecretType, serviceID: String?, fields: Map<String, String>) {
        validateKey(key)
        if (key.startsWith("ox.")) throw SecretError("Secret key is reserved")
        if (fields.keys != type.fields.toSet() || type.fields.any { fields[it].isNullOrEmpty() }) throw SecretError("Enter every ${type.raw} field")
        val value = JsonObject(fields.toSortedMap().mapValues { JsonPrimitive(it.value) }).toString()
        if (value.toByteArray().size > MAX_VALUE_BYTES) throw SecretError("Secret value must be a flat JSON object of string fields")
        val displayName = displayName(type, serviceID, key, fields)
        validateDisplayName(displayName)
        val current = index()
        val existing = current.entries.firstOrNull { it.key == key }
        if (existing?.type != null && existing.type != type) throw SecretError("Secret value must contain exactly the ${existing.type.raw} fields")
        val entry = (existing ?: SecretEntry(key, displayName)).copy(displayName = displayName, type = type, serviceID = serviceID ?: existing?.serviceID)
        values.write("secret:$key", value)
        if (values.read("secret:$key") != value) throw SecretError("Secret entry could not be verified")
        save(current.copy(entries = current.entries.filter { it.key != key } + entry))
    }

    @Synchronized
    fun delete(key: String) {
        val current = index()
        values.remove("secret:$key")
        save(current.copy(entries = current.entries.filter { it.key != key }))
    }

    private fun index(): SecretIndex =
        if (!indexFile.exists()) SecretIndex() else json.decodeFromString(SecretIndex.serializer(), indexFile.readText()).also { it.validate() }

    private fun save(index: SecretIndex) {
        index.validate()
        indexFile.parentFile?.mkdirs()
        val staged = File(indexFile.parentFile, "${indexFile.name}.tmp")
        staged.writeText(json.encodeToString(SecretIndex.serializer(), index.copy(entries = index.entries.sortedBy { it.key })))
        if (!staged.renameTo(indexFile)) throw SecretError("Could not save secrets")
        OxLog.info("secret.index.saved", "entries" to index.entries.size)
    }

    companion object {
        private const val MAX_VALUE_BYTES = 16_384
        private val KEY = Regex("^[A-Za-z0-9][A-Za-z0-9._-]*$")

        fun validateKey(key: String) {
            if (key.toByteArray().size > 128 || !KEY.matches(key)) throw SecretError("Invalid secret key")
        }

        fun validateDisplayName(name: String) {
            if (name.isEmpty() || name.codePointCount(0, name.length) > 80 || name != Normalizer.normalize(name, Normalizer.Form.NFC)) throw SecretError("Invalid secret display name")
        }

        fun displayName(type: SecretType, serviceID: String?, key: String, values: Map<String, String>): String {
            if (type == SecretType.Account) values["username"]?.takeIf { it.isNotEmpty() }?.let { return it.take(80) }
            return (serviceID?.substringAfter(':') ?: key).take(80)
        }

        fun redact(text: String, secrets: Collection<String>): String = secrets.filter { it.length >= 4 }.fold(text) { result, secret ->
            forms(secret).fold(result) { current, form -> if (form.isNotEmpty() && form in current) current.replace(form, "[redacted]") else current }
        }

        private fun forms(secret: String): List<String> {
            val encoded = java.util.Base64.getEncoder().encodeToString(secret.toByteArray())
            return listOf(secret, encoded, encoded.trimEnd('='), java.net.URLEncoder.encode(secret, "UTF-8").replace("+", "%20"))
        }
    }
}

/** Repository tokens bound to their repository and origin host, as iOS Secret.saveRepositoryToken and repositoryToken. */
class RepositoryTokenStore(context: Context, private val profileId: String) : ai.openox.ox.runtime.services.repository.RepositoryTokens {
    private val values = ProviderKeys(context, "repository-tokens")

    private fun key(repositoryId: String) = "$profileId:$repositoryId"

    override fun read(repositoryId: String, origin: String): String? {
        val stored = values.read(key(repositoryId)) ?: return null
        val fields = runCatching { Json.parseToJsonElement(stored) as JsonObject }.getOrNull() ?: return null
        if ((fields["destination"] as? JsonPrimitive)?.contentOrNull != destination(origin)) return null
        return (fields["token"] as? JsonPrimitive)?.contentOrNull
    }

    override fun save(repositoryId: String, origin: String, token: String) {
        values.write(key(repositoryId), JsonObject(mapOf("destination" to JsonPrimitive(destination(origin)), "token" to JsonPrimitive(token))).toString())
        OxLog.info("repositoryTokens.saved", "repository" to repositoryId)
    }

    override fun remove(repositoryId: String) {
        values.remove(key(repositoryId))
    }

    private fun destination(origin: String) = "https://" + (runCatching { java.net.URI(origin).host }.getOrNull() ?: "")
}

package ai.openox.ox.runtime.credentials

import ai.openox.ox.diagnostics.OxLog
import ai.openox.ox.platform.models.SecretReference
import ai.openox.ox.runtime.services.ActionPolicy
import java.lang.ref.WeakReference
import java.util.Base64
import java.util.UUID
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive

data class SecretUse(val key: String, val consumer: String) {
    val action: String get() = "$PREFIX$key@$consumer"

    val consumerNamespace: String get() = consumer.substringBeforeLast(':', consumer)

    fun policy(secrets: Secret): ActionPolicy {
        val entry = runCatching { secrets.entry(key) }.getOrNull()?.takeIf { it.type != null && it.usePolicy == "reusable" } ?: return ActionPolicy.Block
        val rules = entry.access.orEmpty()
        return (rules.firstOrNull { it.consumer == consumer } ?: rules.firstOrNull { it.consumer == consumerNamespace })?.let { ActionPolicy.of(it.policy) } ?: ActionPolicy.Ask
    }

    fun allow(secrets: Secret): Boolean = try {
        secrets.setAccess(key, consumerNamespace, ActionPolicy.Allow)
        true
    } catch (error: Exception) {
        OxLog.error("SecretUse.allow", error, "key" to key, "consumer" to consumerNamespace)
        false
    }

    companion object {
        const val PREFIX = "secret-use:"

        fun of(action: String): SecretUse? {
            if (!action.startsWith(PREFIX)) return null
            val rest = action.removePrefix(PREFIX)
            val separator = rest.indexOf('@').takeIf { it >= 0 } ?: return null
            val key = rest.substring(0, separator)
            val consumer = rest.substring(separator + 1)
            return if (key.isEmpty() || consumer.isEmpty()) null else SecretUse(key, consumer)
        }
    }
}

sealed class SecretAttemptError(message: String) : Exception(message) {
    class InvalidReference : SecretAttemptError("Secret reference is invalid; pass { \$secret: key } from ox.service.inspect.")
    class NotPassed : SecretAttemptError("This secret was not passed to this action.")
    class Unavailable : SecretAttemptError("Secret unavailable.")
    class NotOwner : SecretAttemptError("Only the service that owns this secret can retrieve it.")
    class WrongOrigin : SecretAttemptError("Secret retrieval is allowed only on the owning service's domain.")
    class Denied : SecretAttemptError("The user did not allow this action to use the secret.")
    class ApprovalRequired : SecretAttemptError("Waiting for the user to allow this action to use the secret.")
}

class SecretAttempt(
    private val secrets: Secret,
    val consumer: String,
    val keys: Set<String>,
    private val approve: suspend (SecretUse, String) -> Boolean,
) {
    val id: UUID = UUID.randomUUID()
    private val approved = mutableSetOf<String>()
    private val awaiting = mutableSetOf<String>()
    private val released = mutableSetOf<String>()
    var denied = false
        private set
    var retrievals = 0
        private set

    init {
        synchronized(live) {
            live.removeAll { it.get() == null }
            live += WeakReference(this)
        }
    }

    val awaitingApproval: Set<String> get() = awaiting.toSet()

    val holdsValues: Boolean get() = released.isNotEmpty()

    val owners: Set<String> get() = keys.mapNotNull { SecretInputs.entry(it)?.serviceID ?: runCatching { secrets.entry(it)?.serviceID }.getOrNull() }.toSet()

    private val shortID: String get() = id.toString().uppercase().take(8)

    suspend fun authorize(): Boolean {
        for (key in keys.sorted()) {
            if (key in approved || key.startsWith(SecretInputs.PREFIX)) continue
            val use = SecretUse(key, consumer)
            when (use.policy(secrets)) {
                ActionPolicy.Block -> {
                    OxLog.info("SecretAttempt.authorize", "id" to shortID, "key" to key, "consumer" to consumer, "policy" to "block")
                    return false
                }
                ActionPolicy.Allow -> approved += key
                ActionPolicy.Ask -> {
                    val entry = runCatching { secrets.entry(key) }.getOrNull()
                    if (entry == null || !approve(use, entry.displayName)) {
                        OxLog.info("SecretAttempt.authorize", "id" to shortID, "key" to key, "consumer" to consumer, "answer" to "denied")
                        return false
                    }
                    approved += key
                }
            }
        }
        return true
    }

    suspend fun authorizePending(): Boolean {
        val pending = awaiting.sorted()
        awaiting.clear()
        for (key in pending) {
            if (key in approved) continue
            val entry = runCatching { secrets.entry(key) }.getOrNull()
            if (entry == null || !approve(SecretUse(key, consumer), entry.displayName)) {
                denied = true
                OxLog.info("SecretAttempt.authorize", "id" to shortID, "key" to key, "consumer" to consumer, "answer" to "denied")
                return false
            }
            approved += key
        }
        return true
    }

    fun retrieve(value: JsonElement, namespace: String, host: String?): JsonElement {
        val reference = SecretReference.of(value) ?: throw SecretAttemptError.InvalidReference()
        if (reference.key !in keys) throw SecretAttemptError.NotPassed()
        SecretInputs.entry(reference.key)?.let { input ->
            if (input.serviceID != namespace) throw SecretAttemptError.NotOwner()
            if (host != null && !host(host, input.serviceID)) throw SecretAttemptError.WrongOrigin()
            if (input.value.length >= 4) released += input.value
            retrievals += 1
            OxLog.info("SecretAttempt.retrieve", "id" to shortID, "input" to true, "consumer" to consumer, "owner" to input.serviceID)
            return JsonPrimitive(input.value)
        }
        val entry = secrets.entry(reference.key)
        val type = entry?.type ?: throw SecretAttemptError.Unavailable()
        val owner = entry.serviceID ?: throw SecretAttemptError.Unavailable()
        if (owner != namespace) throw SecretAttemptError.NotOwner()
        if (host != null && !host(host, owner)) throw SecretAttemptError.WrongOrigin()
        when (SecretUse(reference.key, consumer).policy(secrets)) {
            ActionPolicy.Block -> {
                denied = true
                throw SecretAttemptError.Denied()
            }
            ActionPolicy.Allow -> approved += reference.key
            ActionPolicy.Ask -> if (reference.key !in approved) {
                awaiting += reference.key
                throw SecretAttemptError.ApprovalRequired()
            }
        }
        val fields = secrets.fields(reference.key)?.takeIf { it.keys == type.fields.toSet() } ?: throw SecretAttemptError.Unavailable()
        released += fields.values.filter { it.length >= 4 }
        retrievals += 1
        OxLog.info("SecretAttempt.retrieve", "id" to shortID, "key" to reference.key, "consumer" to consumer, "owner" to owner, "field" to (reference.field ?: "all"))
        reference.field?.let { return JsonPrimitive(fields[it].orEmpty()) }
        return JsonObject(fields.mapValues { JsonPrimitive(it.value) })
    }

    fun substitute(value: JsonElement, namespace: String): JsonElement = when {
        SecretReference.of(value) != null -> retrieve(value, namespace, null)
        value is JsonArray -> JsonArray(value.map { substitute(it, namespace) })
        value is JsonObject -> JsonObject(value.mapValues { substitute(it.value, namespace) })
        else -> value
    }

    fun redact(value: JsonElement): JsonElement = redact(value, released)

    fun redact(text: String): String = redact(text, released)

    companion object {
        private val live = mutableListOf<WeakReference<SecretAttempt>>()

        private fun attempts(): List<SecretAttempt> = synchronized(live) { live.mapNotNull { it.get() } }

        fun redactLive(value: JsonElement): JsonElement = attempts().fold(value) { result, attempt -> attempt.redact(result) }

        fun redactLive(text: String): String = attempts().fold(text) { result, attempt -> attempt.redact(result) }

        fun prepare(secrets: Secret, args: JsonElement, scope: Int): Pair<JsonElement, Set<String>> {
            if (SecretReference.collect(args).isEmpty()) return args to emptySet()
            val keys = mutableSetOf<String>()
            val annotated = SecretReference.annotate(args) { reference ->
                if (reference.key.startsWith(SecretInputs.PREFIX)) {
                    val input = SecretInputs.entry(reference.key)?.takeIf { reference.field == null && it.scope == scope } ?: throw SecretAttemptError.InvalidReference()
                    keys += reference.key
                    return@annotate input.serviceID
                }
                val entry = secrets.entry(reference.key)?.takeIf { it.usePolicy == "reusable" } ?: throw SecretAttemptError.InvalidReference()
                val type = entry.type ?: throw SecretAttemptError.InvalidReference()
                val owner = entry.serviceID ?: throw SecretAttemptError.InvalidReference()
                if (reference.field != null && reference.field !in type.fields) throw SecretAttemptError.InvalidReference()
                keys += reference.key
                owner
            }
            return annotated to keys
        }

        fun redact(value: JsonElement, values: Set<String>): JsonElement {
            if (values.isEmpty()) return value
            return when (value) {
                is JsonPrimitive -> if (value.isString) JsonPrimitive(redact(value.content, values)) else value
                is JsonArray -> JsonArray(value.map { redact(it, values) })
                is JsonObject -> JsonObject(value.mapValues { redact(it.value, values) })
            }
        }

        fun redact(text: String, values: Set<String>): String = values.filter { it.length >= 4 }.fold(text) { result, secret ->
            forms(secret).fold(result) { current, form -> if (form.isNotEmpty() && form in current) current.replace(form, "[redacted]") else current }
        }

        private fun forms(secret: String): List<String> {
            val encoded = Base64.getEncoder().encodeToString(secret.toByteArray())
            return listOf(secret, encoded, encoded.trimEnd('='), java.net.URLEncoder.encode(secret, "UTF-8").replace("+", "%20"))
        }

        fun host(host: String, owner: String): Boolean {
            val separator = owner.indexOf(':').takeIf { it >= 0 } ?: return false
            val domain = owner.substring(separator + 1).lowercase()
            val candidate = host.lowercase()
            return candidate == domain || candidate.endsWith(".$domain")
        }
    }
}

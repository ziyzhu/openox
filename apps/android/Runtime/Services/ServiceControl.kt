package ai.openox.ox.runtime.services

import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject

sealed interface ServiceControl {
    val domain: String
    val serviceName: String?

    data class Login(override val domain: String, override val serviceName: String?) : ServiceControl
    data class BotControl(override val domain: String, override val serviceName: String?, val args: JsonElement) : ServiceControl
    data class Payment(override val domain: String, override val serviceName: String?, val args: JsonElement) : ServiceControl

    companion object {
        fun decode(value: JsonObject): ServiceControl? {
            val domain = value.string("domain") ?: return null
            val serviceName = value.string("serviceName")
            return when (value.string("type")) {
                "signIn" -> Login(domain, serviceName)
                "botControl" -> BotControl(domain, serviceName, value["args"] ?: return null)
                "payment" -> Payment(domain, serviceName, value["args"] ?: return null)
                else -> null
            }
        }
    }
}

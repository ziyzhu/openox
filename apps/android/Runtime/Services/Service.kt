package ai.openox.ox.runtime.services

import ai.openox.ox.runtime.services.api.APIService
import ai.openox.ox.runtime.services.mcp.McpServices
import ai.openox.ox.runtime.services.native.NativeServiceOperations
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull

class Service(
    val domain: String,
    val title: String,
    val summary: String,
    val implementation: Implementation,
    val loginState: LoginState,
) {
    sealed interface Implementation {
        data class Web(val definition: ServiceDefinition) : Implementation
        data class Api(val service: APIService) : Implementation
        data class IOS(val service: NativeServiceOperations.Service) : Implementation
        data class Mcp(val definition: McpServices.Definition) : Implementation
    }

    data class Action(val id: String, val label: String, val description: String?)

    enum class LoginState(val raw: String) {
        NotRequired("notRequired"), SignedIn("signedIn"), SignedOut("signedOut"), Authorized("authorized"), NotAuthorized("notAuthorized"), Unknown("unknown");

        val isAuthenticated: Boolean get() = this == SignedIn || this == Authorized

        companion object {
            fun of(raw: String?): LoginState = entries.firstOrNull { it.raw == raw } ?: Unknown
        }
    }

    enum class Auth(val loginState: LoginState) {
        NotRequired(LoginState.NotRequired), Authorized(LoginState.Authorized), AuthorizationRequired(LoginState.NotAuthorized), NotAuthorized(LoginState.NotAuthorized)
    }

    val exposedActions: List<Action>
        get() = when (implementation) {
            is Implementation.Web -> implementation.definition.actions
            is Implementation.Api -> implementation.service.actions
            is Implementation.IOS -> implementation.service.actions
            is Implementation.Mcp -> emptyList()
        }.mapNotNull { action ->
            val id = action.string("id") ?: return@mapNotNull null
            Action(id, action.string("label") ?: id, action.string("description"))
        }

    companion object {
        fun web(definition: ServiceDefinition) = Service(
            definition.domain, definition.name, definition.description.orEmpty(), Implementation.Web(definition),
            if (definition.sessions) LoginState.Unknown else LoginState.NotRequired,
        )

        fun mcp(definition: McpServices.Definition, login: String) =
            Service(definition.domain, definition.name, definition.description.orEmpty(), Implementation.Mcp(definition), LoginState.of(login))

        fun api(service: APIService, title: String, login: String) =
            Service(service.domain, title, service.manifest.text("description"), Implementation.Api(service), LoginState.of(login))

        fun native(service: NativeServiceOperations.Service, login: String) =
            Service(service.domain, service.name, service.manifest.text("description"), Implementation.IOS(service), LoginState.of(login))

        private fun JsonObject.text(key: String) = (this[key] as? JsonPrimitive)?.contentOrNull.orEmpty()
    }
}

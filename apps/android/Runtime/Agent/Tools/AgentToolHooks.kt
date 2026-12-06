package ai.openox.ox.runtime.agent.tools

import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject

/** Before a tool call runs: block it with a reason, as iOS BeforeToolCallResult. */
data class BeforeToolCallResult(val block: Boolean = false, val reason: String? = null)

/** After a tool call ran: replace its content, error flag or termination, as iOS AfterToolCallResult. */
data class AfterToolCallResult(val content: JsonArray? = null, val isError: Boolean? = null, val terminate: Boolean? = null)

typealias BeforeToolCallHook = suspend (toolCall: JsonObject) -> BeforeToolCallResult?
typealias AfterToolCallHook = suspend (toolCall: JsonObject, result: JsonObject) -> AfterToolCallResult?

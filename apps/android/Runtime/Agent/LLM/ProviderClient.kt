package ai.openox.ox.runtime.agent.llm

import ai.openox.ox.diagnostics.OxLog
import ai.openox.ox.runtime.agent.AssistantAssembler
import ai.openox.ox.runtime.modelproviders.AuthKind
import ai.openox.ox.runtime.modelproviders.ModelDefinition
import ai.openox.ox.runtime.modelproviders.ProviderDefinition
import ai.openox.ox.runtime.modelproviders.WireProtocol
import java.io.IOException
import kotlin.coroutines.coroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.isActive
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.intOrNull
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient


class ModelRequest(
    val conversationId: Int,
    val provider: ProviderDefinition,
    val model: ModelDefinition,
    val key: String?,
    val sessionId: String,
    val effort: String?,
    val systemPrompt: String,
    val messages: List<JsonObject>,
    val tools: List<JsonObject>,
    val maxTokens: Int?,
)

class ModelFailure(message: String, val kind: LLMFailureKind = llmFailureKind(message = message)) : Exception(message)

class ModelTransports(internal val http: OkHttpClient) {
    suspend fun stream(request: ModelRequest, emit: (JsonElement) -> Unit) {
        val assembler = AssistantAssembler(request, emit)
        val started = System.nanoTime()
        var outcome = "error"
        try {
            if (request.provider.needsKey && request.key == null) throw ModelFailure(if (request.provider.auth.kind == AuthKind.OAuth || (request.provider.auth.kind == AuthKind.Custom && request.provider.auth.adapter !in KEYED_ADAPTERS)) "Sign in to ${request.provider.name} in Settings" else "Add an API key for ${request.provider.name} in Settings")
            val reason = when (request.provider.api) {
                WireProtocol.ChatCompletions -> chatCompletions(request, assembler)
                WireProtocol.AnthropicMessages -> anthropicMessages(request, assembler)
                WireProtocol.Responses -> responses(request, assembler)
                WireProtocol.Gemini -> gemini(request, assembler)
                WireProtocol.Web -> throw ModelFailure("${request.provider.name} is a website, not a model provider")
            }
            outcome = assembler.finish(reason)
        } catch (error: ModelFailure) {
            outcome = "error"
            assembler.fail(error.message ?: "The model request failed", error.kind)
        } catch (error: IOException) {
            coroutineContext.ensureActive()
            assembler.fail("Could not reach ${request.provider.name}: ${error.message ?: error.javaClass.simpleName}", LLMFailureKind.Network)
        } finally {
            if (!coroutineContext.isActive) outcome = "aborted"
            OxLog.info(
                "model.end", "provider" to request.provider.id, "model" to request.model.id, "outcome" to outcome,
                "durationMs" to (System.nanoTime() - started) / 1_000_000, "messages" to request.messages.size, "effort" to request.effort,
            )
        }
    }

}

internal fun JsonObject.string(key: String): String? = (this[key] as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull

internal fun JsonObject.int(key: String): Int? = (this[key] as? JsonPrimitive)?.intOrNull

internal fun JsonObject.images(): List<JsonObject> =
    (this["content"] as? JsonArray).orEmpty().filterIsInstance<JsonObject>().filter { it.string("type") == "image" && it.string("data") != null && it.string("mimeType") != null }

/** Whether a media block carries a PDF rather than an image; both travel as pi image blocks. */
internal val JsonObject.isPdf: Boolean get() = string("mimeType") == "application/pdf"

internal fun JsonObject.calls(): List<JsonObject> =
    (this["content"] as? JsonArray).orEmpty().filterIsInstance<JsonObject>().filter { it.string("type") == "toolCall" }

internal fun JsonObject.blocks(type: String, field: String): String =
    (this["content"] as? JsonArray).orEmpty().mapNotNull { block -> (block as? JsonObject)?.takeIf { it.string("type") == type }?.string(field) }.joinToString("")

/** The identity Anthropic requires first for Claude Pro/Max OAuth tokens, as iOS AnthropicProvider.subscriptionSystemIdentity. */
internal const val CLAUDE_SUBSCRIPTION_IDENTITY = ai.openox.ox.runtime.agent.llm.providers.AnthropicProvider.SUBSCRIPTION_SYSTEM_IDENTITY
internal val JSON_MEDIA = "application/json".toMediaType()
internal val ADAPTER_HEADERS = mapOf(
    "openrouter" to ai.openox.ox.runtime.agent.llm.providers.openrouter.OpenRouterProvider.headers,
    "xai" to ai.openox.ox.runtime.agent.llm.providers.xai.XAIProvider.headers,
    "github-copilot" to ai.openox.ox.runtime.agent.llm.providers.githubcopilot.GitHubCopilotProvider.headers,
)
internal val KEYED_ADAPTERS = setOf("openrouter", "xai")
internal val CONVERSATION_ROLES = setOf("user", "assistant", "system")

package ai.openox.ox.runtime.agent

import kotlinx.serialization.json.JsonObject

/** The system prompt, messages and tools of one model call, as iOS AgentContext; Android keeps messages as pi-ai JSON. */
data class AgentContext(val systemPrompt: String, val messages: List<JsonObject>, val tools: List<JsonObject>)

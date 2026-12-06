package ai.openox.ox.runtime.agent.llm

import ai.openox.ox.runtime.modelproviders.ModelDefinition

/** Input and output kinds a model accepts, as iOS ProviderModelModality. */
enum class ProviderModelModality(val raw: String) { Text("text"), Image("image"), Pdf("pdf"), Audio("audio"), Video("video") }

/** The model fields the runtime reads, derived from a provider ModelDefinition, as iOS ProviderModel. */
val ModelDefinition.inputModalities: Set<ProviderModelModality>
    get() = (input ?: listOf("text", "image")).mapNotNull { name -> ProviderModelModality.entries.firstOrNull { it.raw == name } }.toSet()

val ModelDefinition.defaultReasoningEffort: String? get() = if ("medium" in reasoningEfforts) "medium" else reasoningEfforts.firstOrNull()

fun ModelDefinition.selectedReasoningEffort(requested: String?): String? = requested?.takeIf { it in reasoningEfforts } ?: defaultReasoningEffort

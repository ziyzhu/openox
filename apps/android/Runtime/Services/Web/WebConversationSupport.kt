package ai.openox.ox.runtime.services.web

import ai.openox.ox.runtime.agent.llm.LLMFailureKind

/** A website conversation failure with the model-provider failure kind it maps to, as iOS WebsiteProviderError. */
class WebsiteProviderError(message: String, val failureKind: LLMFailureKind = LLMFailureKind.Provider) : Exception(message)

/** A file staged into a website before a conversation submission, as iOS WebsiteAttachment. */
class WebsiteAttachment(val name: String, val mimeType: String, val data: ByteArray)

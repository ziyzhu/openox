package ai.openox.ox.runtime.agent.llm

/**
 * Bounds on file bytes sent to a model in one call, as iOS ProviderFileInputs: each file at most 32 MiB and four
 * files' worth in total. Android inlines images from tool results, so the budget applies to those.
 */
object ProviderFileInputs {
    const val FILE_BYTES = 32L * 1024 * 1024
    const val GROUP_BYTES = 4 * FILE_BYTES
}

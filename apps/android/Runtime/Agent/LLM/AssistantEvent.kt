package ai.openox.ox.runtime.agent.llm

/** Streamed model event types the native model emits, as iOS AssistantEvent; the payloads are pi-ai JSON. */
object AssistantEvent {
    const val START = "start"
    const val TEXT_DELTA = "text_delta"
    const val TEXT_END = "text_end"
    const val THINKING_DELTA = "thinking_delta"
    const val THINKING_END = "thinking_end"
    const val TOOL_CALL_DELTA = "toolcall_delta"
    const val TOOL_CALL_END = "toolcall_end"
    const val DONE = "done"
    const val FAILED = "error"
}

package ai.openox.ox.runtime.agent

/** Agent loop events Ox observes, as iOS AgentEvent; on Android they arrive from pi-durable as agentEvents JSON with these types. */
object AgentEvent {
    const val RUN_STARTED = "agent_start"
    const val GENERATION_STARTED = "turn_start"
    const val MESSAGE_START = "message_start"
    const val MESSAGE_UPDATE = "message_update"
    const val MESSAGE_END = "message_end"
    const val TOOL_EXECUTION_START = "tool_execution_start"
    const val TOOL_EXECUTION_END = "tool_execution_end"
    const val GENERATION_FINISHED = "turn_end"
    const val COMPACTED = "compaction_end"
    const val RUN_FINISHED = "agent_settled"
}

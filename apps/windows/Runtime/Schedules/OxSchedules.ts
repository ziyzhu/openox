import scheduleContracts from "../../../../packages/agent/src/functions/schedule/contracts.json" with { type: "json" };
import type { OxFunctionCall, OxFunctionHandler, OxFunctionHost } from "../VM/OxFunctionBridge";
import type { ScheduleToolInput, ScheduleToolName } from "./Schedules";

export function scheduleFunctions(host: OxFunctionHost,
  schedule: (name: ScheduleToolName, input: ScheduleToolInput, conversation: string) => Promise<unknown>): Record<string, OxFunctionHandler> {
  const operation = (name: ScheduleToolName) => async (options: Record<string, unknown>, call: OxFunctionCall) => {
    const input = options as ScheduleToolInput;
    if (name !== "list" && name !== "complete") await host.confirm(call, "Schedule " + name, input.purpose, input);
    call.signal.throwIfAborted();
    return schedule(name, input, call.conversation);
  };
  return Object.fromEntries(Object.keys(scheduleContracts).map(name => [name, operation(name.slice("ox.schedule.".length) as ScheduleToolName)]));
}

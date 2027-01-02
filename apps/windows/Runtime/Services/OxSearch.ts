import type { OxFunctionHandler, OxFunctionHost } from "../VM/OxFunctionBridge";
import { searchWeb, type WebSearchInput } from "./Web/WebSearch";

export function searchFunctions(host: OxFunctionHost): Record<string, OxFunctionHandler> {
  return {
    "ox.web.search": async (options, call) => {
      const input = options as WebSearchInput;
      await host.approveBuiltIn("ox.web.search", call, input.purpose, { query: input.query });
      return searchWeb(host.services, input, service => host.attachService(call, service, input.purpose),
        (signal, title, detail, args, always) => host.confirm(call, title, detail, args, signal, always), call.signal);
    },
  };
}

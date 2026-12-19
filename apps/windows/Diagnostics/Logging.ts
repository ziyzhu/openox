import { AsyncLocalStorage } from "node:async_hooks";
import { isMainThread, threadId } from "node:worker_threads";
import { LogFile, type LogLevel } from "./LogFile";

type Context = { conversationID?: string; turnID?: string; requestID?: string };

const order: Record<LogLevel, number> = { debug: 0, info: 1, warning: 2, error: 3 };
const scope = new AsyncLocalStorage<Context>();

export const LogContext = {
  current: () => scope.getStore() ?? {},
  run<T>(context: Context, action: () => T) { return scope.run({ ...scope.getStore(), ...context }, action); },
};

export class Logger {
  minLevel: LogLevel = process.env.OX_LOG_LEVEL === "debug" ? "debug" : "info";
  constructor(readonly category: string) {}

  debug(message: string) { this.emit("debug", message); }
  info(message: string) { this.emit("info", message); }
  warning(message: string) { this.emit("warning", message); }
  error(message: string) { this.emit("error", message); }

  private emit(level: LogLevel, message: string) {
    if (order[level] < order[this.minLevel]) return;
    const context = LogContext.current();
    const prefix = [context.conversationID && `conversation=${context.conversationID}`, context.turnID && `turn=${context.turnID}`].filter(Boolean).join(" ");
    const text = prefix ? `${prefix} ${message}` : message;
    const thread = isMainThread ? "main" : `t${threadId}`;
    const location = new Error().stack?.split("\n")[3]?.match(/([^/\\(]+:\d+):\d+\)?$/)?.[1] ?? "";
    const line = `[${this.category}] ${text}`;
    if (level === "error") console.error(line);
    else if (level === "warning") console.warn(line);
    else if (process.env.OX_LOG_CONSOLE === "1") console.log(line);
    LogFile.shared.append(new Date(), level, this.category, thread, `[${location}]`, message, { conversation: context.conversationID, turn: context.turnID, request: context.requestID });
  }
}

export const Log = {
  app: new Logger("App"),
  ui: new Logger("UI"),
  agent: new Logger("Agent"),
  network: new Logger("Network"),
  service: new Logger("Service"),
  webView: new Logger("WebView"),
  webFetch: new Logger("WebFetch"),
  session: new Logger("Session"),
  perf: new Logger("Perf"),
};

export const errorText = (error: unknown) => error instanceof Error ? error.message : String(error);
export const errorType = (error: unknown) => error instanceof Error ? error.name : typeof error;

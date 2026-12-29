import type { Providers } from "../../Windows/Main/providers";
import { OxFunctionError } from "../VM/OxFunctionError";
import { modelChoice } from "./ProviderDefinition";
import { generate } from "./ProviderGeneration";
import type { OxFunctionHandler, OxFunctionHost } from "../VM/OxFunctionBridge";

export function providerFunctions(host: OxFunctionHost, providers: Providers, login: (id: string) => Promise<unknown>): Record<string, OxFunctionHandler> {
  const id = (options: Record<string, unknown>) => String(options.id);
  const approved = async (action: string, options: Record<string, unknown>, call: Parameters<OxFunctionHandler>[1]) => {
    await host.approveBuiltIn(action, call, String(options.purpose), { id: id(options) });
    call.signal.throwIfAborted();
  };
  return {
    "ox.provider.default": async () => providers.defaults(),
    "ox.provider.list": () => providers.summaries(),
    "ox.provider.get": async options => providers.definition(id(options)),
    "ox.provider.models": async options => {
      const available = (await providers.list()).find(item => item.id === id(options))?.configured ?? false;
      return providers.models.getModels(id(options)).map(model => ({
        id: model.id, name: model.name, available, contextTokens: model.contextWindow, outputTokens: model.maxTokens,
        input: [...model.input].sort(), output: ["text"],
        reasoningEfforts: modelChoice(model).thinkingLevels?.map(level => level === "off" ? "none" : level) ?? (model.reasoning ? ["low", "medium", "high"] : []),
      }));
    },
    "ox.provider.generate": async (options, call) => {
      await host.approveBuiltIn("ox.provider.generate", call, String(options.purpose), { id: id(options), model: options.model, messages: options.messages, systemPrompt: options.systemPrompt, maxOutputTokens: options.maxOutputTokens });
      call.signal.throwIfAborted();
      return generate(providers, options, call.signal);
    },
    "ox.provider.validate": async options => ({ id: providers.validate(options.provider).id, valid: true }),
    "ox.provider.save": async (options, call) => {
      const { id, url } = providers.validate(options.provider);
      await host.approveBuiltIn("ox.provider.save", call, `${String(options.purpose)}\nServer: ${new URL(url).origin}`, { id, url });
      call.signal.throwIfAborted();
      await providers.save(options.provider);
      call.signal.throwIfAborted();
      return { id, saved: true };
    },
    "ox.provider.delete": async (options, call) => {
      await approved("ox.provider.delete", options, call);
      await providers.remove(id(options));
      return { id: id(options), deleted: true };
    },
    "ox.provider.authenticate": async (options, call) => {
      const choice = (await providers.list()).find(item => item.id === id(options));
      if (!choice) throw new Error("Model provider not found");
      const cancelled = new OxFunctionError("cancelled", "Provider authentication was cancelled.", "Stop. Do not reopen authentication unless the user asks.");
      if (await providers.status(choice.id) === "not-required" || (choice.auth === "ambient" && !choice.acceptsKey)) return { id: choice.id, status: "not-required" };
      try {
        if (choice.auth === "oauth") {
          await login(choice.id);
          return { id: choice.id, status: "authenticated" };
        }
        const form = { fields: [{ name: "key", label: "API key", kind: "secure" as const }] };
        await host.form(call, String(options.purpose), `Enter the API key for ${choice.name}. Ox saves it on this PC and never shows it to the agent.`, form,
          async (values, check) => { check(); await providers.key(choice.id, values.key!); });
        return { id: choice.id, status: "credential-stored" };
      } catch (error) {
        if (call.signal.aborted || /cancel/i.test(String((error as Error).message))) throw cancelled;
        throw error;
      }
    },
    "ox.provider.deauthenticate": async (options, call) => {
      await approved("ox.provider.deauthenticate", options, call);
      await providers.logout(id(options));
      return { id: id(options), status: await providers.status(id(options)) };
    },
  };
}

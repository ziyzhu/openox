import type { WebSession } from "../../Windows/Shared/contracts";
import { SecretAttempt } from "../Credentials/SecretAttempt";
import type { ServiceCaller } from "./Service";
import type { OxFunctionHandler, OxFunctionHost } from "../VM/OxFunctionBridge";
import { isStandardAction } from "./Web/ModelServiceContract";

type ServiceInvocation = { purpose: string; name: string; input?: Record<string, unknown>; session?: WebSession; frameId?: string };

export function actionFunctions(host: OxFunctionHost): Record<string, OxFunctionHandler> {
  const services = host.services;
  return {
    "ox.service.invoke": async (options, call) => {
      const { name, input = {}, session, frameId, purpose } = options as ServiceInvocation;
      const end = name.lastIndexOf(":");
      const id = name.slice(0, end).replace(/^ios:/, "device:");
      const action = name.slice(end + 1);
      const signal = call.signal;
      const approve = (title: string, detail: string, value?: unknown, operation = signal, always?: boolean) => host.confirm(call, title, detail, value, operation, always);
      const scope = SecretAttempt.references(input).length > 0 ? await host.secretScope(call) : undefined;
      const web = services.get(id).view.kind === "web";
      if (isStandardAction(services.get(id).view.kind, action)) throw new Error("The service does not declare this action");
      if (web ? !frameId : !!frameId || !!session) throw new Error(web ? "Select a fresh live frameId for the website action." : "Only web services accept frameId or session.");
      const login: ServiceCaller["login"] = (service, connect) => host.login(call, service, connect);
      const attach = () => host.attachService(call, id, purpose);
      if (action === "configureCredentials" && services.get(id).view.kind === "api") {
        await attach();
        return services.configureAPICredentials(id, input, approve, (form, submit) =>
          host.form(call, purpose, "Enter the credential for this API service.", form, submit), signal, login);
      }
      if (frameId) {
        return services.callFrame(call.conversation, id, action, input, frameId, session, attach, () => host.attachedServices(call), approve, signal, scope);
      }
      await attach();
      return services.call(id, action, input, approve, signal, undefined, scope, call.conversation, {
        read: async path => {
          await host.approveBuiltIn("ox.fs.read", call, purpose, { path });
          const { data } = await call.files.media(path, signal);
          return data;
        },
        receive: async files => { if (files.length) await host.receiveFiles(call, files); },
        choose: (title, detail, choices) => host.choose(call, title, detail, choices, false),
        login,
        owner: { kind: "conversation", id: call.conversation },
      });
    },
  };
}

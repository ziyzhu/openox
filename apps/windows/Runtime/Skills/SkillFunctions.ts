import type { OxFunctionHandler, OxFunctionHost } from "../VM/OxFunctionBridge";
import type { Skills } from "./Skills";

export function skillFunctions(host: OxFunctionHost, skills: Skills): Record<string, OxFunctionHandler> {
  return {
    "ox.skill.share": async (options, call) => {
      const skill = (await skills.catalog()).skill(String(options.name));
      await host.approveBuiltIn("ox.skill.share", call, String(options.purpose), { name: skill.name });
      call.signal.throwIfAborted();
      const { name, description, services } = await skills.share(skill, () => {
        call.signal.throwIfAborted();
        host.services.checkBuiltIn("ox.skill.share");
      });
      return { name, description, services, path: `skills/${name}/SKILL.md`, source: "local" };
    },
  };
}

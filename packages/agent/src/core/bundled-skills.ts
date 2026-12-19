import { parseSkill, isSkillResourcePath, type Skill } from "@openox/protocol/skills";
import checkout from "../../skills/checkout/SKILL.md" with { type: "text" };
import authenticate from "../../skills/authenticate/SKILL.md" with { type: "text" };
import registration from "../../skills/authenticate/references/registration.md" with { type: "text" };
import signIn from "../../skills/authenticate/scripts/sign-in.js" with { type: "text" };
import evolve from "../../skills/evolve/SKILL.md" with { type: "text" };
import apiService from "../../skills/evolve/references/api-service.md" with { type: "text" };
import farm from "../../skills/farm/SKILL.md" with { type: "text" };
import helpers from "../../skills/evolve/references/helpers.js" with { type: "text" };
import automationGuide from "../../skills/evolve/references/automation.md" with { type: "text" };
import modelSchemas from "../../skills/evolve/references/model-schemas.md" with { type: "text" };
import modelService from "../../skills/evolve/references/model-service.md" with { type: "text" };
import webService from "../../skills/evolve/references/web-service.md" with { type: "text" };
import search from "../../skills/evolve/references/search.md" with { type: "text" };
import importMemory from "../../skills/onboard/references/import-memory.md" with { type: "text" };
import onboard from "../../skills/onboard/SKILL.md" with { type: "text" };
import providers from "../../skills/evolve/references/providers.md" with { type: "text" };
import webAuthentication from "../../skills/evolve/references/web-authentication.md" with { type: "text" };
import webHandoffs from "../../skills/evolve/references/web-handoffs.md" with { type: "text" };
import webCapture from "../../skills/evolve/references/web-capture.md" with { type: "text" };
import serviceIcon from "../../skills/evolve/references/service-icon.md" with { type: "text" };
import skillGuide from "../../skills/evolve/references/skills.md" with { type: "text" };
import visualize from "../../skills/visualize/SKILL.md" with { type: "text" };
import html from "../../skills/visualize/references/html.md" with { type: "text" };
import maps from "../../skills/visualize/references/maps.md" with { type: "text" };
import reactiveExample from "../../skills/visualize/references/reactive-example.md" with { type: "text" };

export type BundledSkill = Omit<Skill, "services" | "resources"> & {
  readonly services: readonly string[];
  readonly resources: Readonly<Record<string, string>>;
  readonly source: "system";
  readonly files: Readonly<Record<string, string>>;
};
function skill(name: string, text: string, resources: Record<string, string> = {}): BundledSkill {
  if (Object.keys(resources).some(path => !isSkillResourcePath(path))) throw new Error(`Invalid bundled skill resources: ${name}`);
  const parsed = parseSkill(text, name);
  const files = Object.freeze({ "SKILL.md": text, ...resources });
  return Object.freeze({ ...parsed, services: Object.freeze(parsed.services),
    resources: Object.freeze(resources), source: "system", files });
}
export const bundledSkills: readonly BundledSkill[] = Object.freeze([
  skill("authenticate", authenticate, { "references/registration.md": registration, "scripts/sign-in.js": signIn }),
  skill("checkout", checkout),
  skill("evolve", evolve, { "references/api-service.md": apiService, "references/helpers.js": helpers,
    "references/automation.md": automationGuide,
    "references/model-schemas.md": modelSchemas, "references/model-service.md": modelService, "references/web-service.md": webService,
    "references/providers.md": providers, "references/web-authentication.md": webAuthentication, "references/web-handoffs.md": webHandoffs,
    "references/web-capture.md": webCapture, "references/service-icon.md": serviceIcon, "references/search.md": search,
    "references/skills.md": skillGuide }),
  skill("farm", farm),
  skill("onboard", onboard, { "references/import-memory.md": importMemory }),
  skill("visualize", visualize, { "references/html.md": html, "references/maps.md": maps, "references/reactive-example.md": reactiveExample }),
]);

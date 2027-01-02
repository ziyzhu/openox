import { dialog } from "electron";
import { randomUUID } from "node:crypto";
import { lstat, readFile } from "node:fs/promises";
import { basename, extname, join } from "node:path";
import { Log } from "../../Diagnostics/Logging";
import type { ProfileFiles } from "../../Runtime/Durable/DurableProfileStore";
import { atomicWrite } from "../../Runtime/Storage/StorageRoot";
import { SkillError, SkillFiles, systemOwner, userOwner, type SkillSource } from "../../Runtime/Skills/SkillFiles";
import { maximumSkillPackageBytes, SkillPackageCodec } from "../../Runtime/Skills/SkillPackage";
import type { Call, Calls, Skill, SkillImport } from "../Shared/contracts";
import type { ServiceHost } from "./service-handlers";
import { skillOrigin } from "./tools";
import type { Workspace } from "./workspace";

export const skillCalls = ["skills", "skillConflicts", "skillSelect", "skillRead", "skillSave", "skillCustomize", "skillShare", "skillExport", "skillImport", "skillImportConfirm", "skillRemove"] as const satisfies readonly Call[];
type SkillCall = typeof skillCalls[number];
type SkillHost = Pick<ServiceHost, "workspace" | "switching" | "closing" | "root" | "smoke" | "window" | "confirm"> & { inactiveFiles(profile?: string): Promise<ProfileFiles | undefined> };

const view = (skill: SkillSource): Skill => ({ name: skill.name, description: skill.description, source: skillOrigin(skill), owner: skill.owner.name, writable: skill.owner.writable });

export async function readSkill(path: string) {
  const extension = extname(path).toLowerCase();
  if (extension !== ".skill" && extension !== ".md") throw new Error("Choose an Ox .skill package or a SKILL.md file.");
  const stat = await lstat(path);
  if (!stat.isFile() || stat.size > maximumSkillPackageBytes) throw new Error("This skill package is too large.");
  const data = await readFile(path);
  if (extension === ".skill") return SkillPackageCodec.decode(data);
  const text = data.toString("utf8");
  const name = /^name:\s*["']?([a-z0-9-]+)["']?\s*$/m.exec(text)?.[1] ?? "";
  if (SkillFiles.isReserved(name)) throw SkillError.reserved(name);
  return SkillFiles.parse(text, name);
}

export function skillHandlers(host: SkillHost) {
  let proposal: { token: string; scope: Workspace; files?: ProfileFiles; skill: SkillSource } | undefined;
  const library = () => host.workspace.tools.library;
  const load = async (name: string, profile?: string) => {
    const files = await host.inactiveFiles(profile);
    const skills = library();
    return { files, skills, skill: (await skills.catalog(files)).skill(name) };
  };
  const propose = async (path: string, profile?: string): Promise<SkillImport> => {
    const scope = host.workspace;
    const [skill, files] = await Promise.all([readSkill(path), host.inactiveFiles(profile)]);
    const exists = await library().hasUserSkill(skill.name, files);
    if (scope !== host.workspace || host.switching) throw new Error("The Profile changed. Open the skill again.");
    proposal = { token: randomUUID(), scope, files, skill };
    Log.ui.info(`SkillImport.ready request=${proposal.token} name=${skill.name} source=${basename(path)}`);
    return { token: proposal.token, name: skill.name, description: skill.description, services: skill.services, exists };
  };
  const handlers: { [K in SkillCall]: (input: Calls[K][0]) => Promise<Calls[K][1]> } = {
    skills: async input => (await library().catalog(await host.inactiveFiles(input?.profile))).skills.map(view),
    skillConflicts: async input => (await library().catalog(await host.inactiveFiles(input?.profile))).conflicts
      .map(({ name, selected, candidates }) => ({ name, selected, candidates: candidates.map(({ owner }) => ({ id: owner.id, name: owner.name })) })),
    skillSelect: async ({ name, source, profile }) => { await library().select(name, source, await host.inactiveFiles(profile)); },
    skillRead: async ({ name, profile }) => {
      const { skill } = await load(name, profile);
      return { ...view(skill), instructions: skill.instructions, services: skill.services, local: skill.owner.id === "repository:local" };
    },
    skillSave: async ({ original, skill, profile }) => {
      if (original === undefined) return view(await library().save(skill, undefined, await host.inactiveFiles(profile)));
      const { files, skills, skill: existing } = await load(original, profile);
      if (!existing.owner.writable) throw new Error("Customize this skill to change it.");
      return view(await skills.upsert({ ...skill, resources: existing.resources }, existing.owner.id, original, files));
    },
    skillCustomize: async ({ name, profile }) => {
      const { files, skills, skill } = await load(name, profile);
      return view(await skills.customize(skill, files));
    },
    skillShare: async ({ name }) => {
      const { skills, skill } = await load(name);
      await skills.share(skill);
    },
    skillExport: async ({ name, profile }) => {
      const { skill } = await load(name, profile);
      const bytes = await SkillPackageCodec.encode(skill);
      const path = host.smoke ? join(host.root, skill.name + ".skill") : (await dialog.showSaveDialog(host.window()!, { title: "Share Skill", defaultPath: skill.name + ".skill",
        filters: [{ name: "Ox Skill", extensions: ["skill"] }] })).filePath;
      if (!path) return false;
      if (extname(path).toLowerCase() !== ".skill") throw new Error("Save the package with a .skill extension.");
      await atomicWrite(path, bytes);
      Log.ui.info(`SkillPackage.export name=${skill.name} bytes=${bytes.length}`);
      return true;
    },
    skillImport: async input => {
      const path = host.smoke ? join(host.root, "skill-preview.skill") : (await dialog.showOpenDialog(host.window()!, { title: "Import Skill", properties: ["openFile"],
        filters: [{ name: "Skills", extensions: ["skill", "md"] }] })).filePaths[0];
      return path ? propose(path, input?.profile) : null;
    },
    skillImportConfirm: async ({ token, resolution }) => {
      const current = proposal;
      if (current?.token !== token || current.scope !== host.workspace || host.switching || host.closing) throw new Error("Open the skill again before adding it.");
      const saved = await library().install(current.skill, resolution, current.files);
      proposal = undefined;
      return view(saved);
    },
    skillRemove: async ({ name, profile }) => {
      const { files, skills, skill } = await load(name, profile);
      if (skill.owner === systemOwner) throw SkillError.reserved(name);
      const message = skill.owner === userOwner ? "This removes the skill from this Profile." : `This removes the skill from the ${skill.owner.name} repository.`;
      if (!await host.confirm(`Delete /${name}?`, message)) return false;
      await skills.delete(skill, files);
      return true;
    },
  };
  return { handlers, propose };
}

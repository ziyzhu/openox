import { bundledSkills } from "@openox/agent";
import type { ProfileFiles } from "../Durable/DurableProfileStore";
import { Log } from "../../Diagnostics/Logging";
import { SkillError, SkillFiles, systemOwner, type SkillSource } from "./SkillFiles";

type SkillSelections = { version: number; sources: Record<string, string> };
type Conflict = { name: string; candidates: SkillSource[]; selected?: string };

const selectionsFile = "skill-selections.json";
export const systemSkills: SkillSource[] = bundledSkills.map(skill => SkillFiles.load(skill.name, new Map(Object.entries(skill.files)), systemOwner));

export class SkillCatalog {
  readonly skills: SkillSource[] = [];
  readonly conflicts: Conflict[] = [];

  constructor(candidates: SkillSource[], selections: Record<string, string>) {
    const grouped = Map.groupBy(candidates, skill => skill.name);
    for (const name of [...new Set([...grouped.keys(), ...Object.keys(selections)])].sort()) {
      const options = (grouped.get(name) ?? []).toSorted((a, b) => a.owner.id < b.owner.id ? -1 : 1);
      const system = options.find(skill => skill.owner === systemOwner);
      if (system) { this.skills.push(system); continue; }
      const source = selections[name];
      const selected = source ? options.find(skill => skill.owner.id === source) : options.length === 1 ? options[0] : undefined;
      if (selected) this.skills.push(selected);
      if (options.length > 1 || source && !selected) this.conflicts.push({ name, candidates: options, selected: selected?.owner.id });
    }
  }

  skill(name: string) {
    const skill = this.skills.find(item => item.name === name);
    if (skill) return skill;
    throw this.conflicts.some(item => item.name === name) ? SkillError.conflict(name) : SkillError.missing(name);
  }
}

export async function skillSelections(files: ProfileFiles): Promise<SkillSelections> {
  const text = await files.text(selectionsFile);
  if (!text) return { version: 1, sources: {} };
  const selections = JSON.parse(text) as SkillSelections;
  if (selections.version !== 1) throw SkillError.invalidPackage();
  return { version: 1, sources: selections.sources ?? {} };
}

export async function selectSkill(files: ProfileFiles, name: string, source: string) {
  if (!SkillFiles.isLocalName(name)) throw SkillError.invalidName();
  const selections = await skillSelections(files);
  selections.sources[name] = source;
  await files.batch(new Map([[selectionsFile, JSON.stringify(selections, null, 2)]]), []);
  Log.ui.info(`Skills.select name=${name} source=${source}`);
}

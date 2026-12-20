import type { FileRecord, ProfileFiles } from "../Durable/DurableProfileStore";
import { Log, errorText } from "../../Diagnostics/Logging";
import type { Services } from "../Services/ServiceManager";
import { SkillCatalog, selectSkill, skillSelections, systemSkills } from "./SkillCatalog";
import { SkillError, SkillFiles, userOwner, type SkillSource } from "./SkillFiles";

export type SkillInput = Pick<SkillSource, "name" | "description" | "instructions" | "services"> & { resources?: Record<string, string> };
export type SkillResolution = "add" | "replace" | "copy";

const maximumTextBytes = 200 * 1024;
const folder = (name: string) => `skills/${name}/`;

function canonicalName(raw: string) {
  const name = SkillFiles.slug(raw);
  if (!SkillFiles.isLocalName(name)) throw SkillError.invalidName();
  if (SkillFiles.isReserved(name)) throw SkillError.reserved(name);
  return name;
}

export class Skills {
  private loaded = new WeakMap<ProfileFiles, { key: string; skills: SkillSource[] }>();

  constructor(private readonly current: () => ProfileFiles, private readonly services: Services) {}

  private get active() { return this.current(); }

  async catalog(inactive?: ProfileFiles) {
    const files = inactive ?? this.active;
    const [users, repositories, selections] = await Promise.all([this.users(files), inactive ? [] : this.services.repositorySkills(), skillSelections(files)]);
    return new SkillCatalog([...systemSkills, ...repositories, ...users], selections.sources);
  }

  private async users(files: ProfileFiles) {
    const records = await files.list("skills");
    const key = JSON.stringify(records.map(file => [file.path, file.sha256]));
    const loaded = this.loaded.get(files);
    if (loaded?.key === key) return loaded.skills;
    const skills: SkillSource[] = [];
    for (const [name, owned] of Map.groupBy(records, file => file.path.split("/")[1] ?? "")) {
      if (!SkillFiles.isLocalName(name) || SkillFiles.isReserved(name)) continue;
      try { skills.push(await this.user(name, owned, files)); }
      catch (error) { Log.agent.warning(`Skills.read failed name=${name} error=${errorText(error)}`); }
    }
    this.loaded.set(files, { key, skills });
    return skills;
  }

  private async user(name: string, records: FileRecord[], files: ProfileFiles) {
    const contents = new Map<string, string>();
    for (const { path } of records) {
      const content = await files.read(path);
      if (typeof content !== "string") throw SkillError.invalidPackage();
      contents.set(path.slice(folder(name).length), content);
    }
    return SkillFiles.load(name, contents, userOwner);
  }

  private async owned(name: string, files: ProfileFiles) {
    return (await files.list("skills")).filter(file => file.path.startsWith(folder(name)));
  }

  async save(input: SkillInput, replacing?: string, files = this.active): Promise<SkillSource> {
    const name = canonicalName(input.name);
    const previous = replacing === undefined ? undefined : canonicalName(replacing);
    const existing = await this.owned(name, files);
    if (existing.length && previous !== name) throw SkillError.exists(name);
    const source = previous === undefined ? [] : await this.owned(previous, files);
    if (previous !== undefined && !source.length) throw SkillError.missing(previous);
    const skill = { ...this.validated({ ...input, name }), resources: input.resources ?? (previous === undefined ? {} : (await this.user(previous, source, files)).resources) };
    SkillFiles.validate(skill);
    const writes = new Map([...SkillFiles.files(skill)].map(([path, text]) => [folder(name) + path, text]));
    if ([...writes.values()].some(text => Buffer.byteLength(text) > maximumTextBytes)) throw SkillError.invalidPackage();
    const removes = [...existing, ...source].map(file => file.path).filter(path => !writes.has(path));
    await files.batch(writes, removes);
    Log.ui.info(`ProfileRepository.saveSkill name=${name} replacing=${previous ?? "-"} files=${writes.size} removed=${removes.length}`);
    return skill;
  }

  private validated({ name, description, instructions, services }: SkillInput): SkillSource {
    if (!description.trim()) throw SkillError.emptyDescription();
    if (!instructions.trim()) throw SkillError.emptyInstructions();
    const domains = [...new Set(services.map(service => service.trim().toLowerCase()).filter(Boolean))];
    return { name, description: description.trim(), instructions: instructions.trim(), services: domains, resources: {}, owner: userOwner };
  }

  async upsert(input: SkillInput, owner: string, replacing?: string, files = this.active) {
    if (owner === userOwner.id) return this.save(input, replacing, files);
    const skill = { ...this.validated({ ...input, name: canonicalName(input.name) }), resources: input.resources ?? {} };
    return this.services.saveLocalSkill(skill, { replacing });
  }

  async delete(skill: SkillSource, files = this.active) {
    if (!skill.owner.writable) throw SkillError.reserved(skill.name);
    if (skill.owner.id !== userOwner.id) { await this.services.deleteLocalSkill(skill.name); return; }
    const owned = await this.owned(skill.name, files);
    if (!owned.length) throw SkillError.missing(skill.name);
    await files.batch(new Map(), owned.map(file => file.path));
    Log.ui.info(`ProfileRepository.deleteSkill name=${skill.name} files=${owned.length}`);
  }

  select(name: string, source: string, files = this.active) { return selectSkill(files, name, source); }

  async customize(skill: SkillSource, files = this.active) {
    const saved = await this.save({ ...skill, name: skill.name + "-copy" }, undefined, files);
    await this.select(saved.name, userOwner.id, files);
    return saved;
  }

  share(skill: SkillSource, check?: () => void) { return this.services.saveLocalSkill(skill, { createOnly: true, check }); }

  async hasUserSkill(name: string, files = this.active) { return (await this.owned(name, files)).length > 0; }

  async install(skill: SkillSource, resolution: SkillResolution, files = this.active) {
    let { name } = skill;
    if (resolution === "copy") for (let suffix = 2; await this.hasUserSkill(name, files); suffix++) name = `${skill.name}-${suffix}`;
    const saved = await this.save({ ...skill, name }, resolution === "replace" ? name : undefined, files);
    Log.ui.info(`SkillImport.saved name=${saved.name} resolution=${resolution}`);
    return saved;
  }
}

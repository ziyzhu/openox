import { isSkillResourcePath } from "@openox/protocol/skills";
import { Log } from "../../Diagnostics/Logging";
import type { Skills } from "./Skills";
import { SkillError, SkillFiles, skillFile, systemOwner, userOwner, type SkillSource } from "./SkillFiles";

export type SkillSession = Map<string, SkillSource>;
type Entry = { path: string; kind: "file" | "directory"; size: number };
const file = (path: string, text: string): Entry => ({ path, kind: "file", size: Buffer.byteLength(text) });
const directory = (path: string): Entry => ({ path, kind: "directory", size: 0 });

export class SkillsMount {
  constructor(private readonly skills: Skills, private readonly session: SkillSession) {}

  private snapshot(name: string) {
    const skill = this.session.get(name);
    return skill && (!SkillFiles.isReserved(name) || skill.owner === systemOwner) ? skill : undefined;
  }

  private async entry(name: string) { return this.snapshot(name) ?? (await this.skills.catalog()).skill(name); }

  async activate(name: string) { this.session.set(name, await this.entry(name)); }

  private async contents(path: string) {
    const [, name = "", ...parts] = path.split("/");
    if (!SkillFiles.isLocalName(name)) throw SkillError.missing(name);
    const skill = await this.entry(name);
    return { skill, files: SkillFiles.files(skill), relative: parts.join("/") };
  }

  async info(path: string): Promise<Entry | undefined> {
    if (path === "skills") return directory(path);
    const { files, relative } = await this.contents(path);
    const text = files.get(relative);
    if (text !== undefined) return file(path, text);
    return !relative || [...files.keys()].some(item => item.startsWith(relative + "/")) ? directory(path) : undefined;
  }

  async list(path: string): Promise<Entry[]> {
    if (path === "skills") {
      const names = new Set([...(await this.skills.catalog()).skills.map(skill => skill.name), ...this.session.keys()]);
      return [...names].sort().map(name => directory("skills/" + name));
    }
    const { files, relative } = await this.contents(path);
    const prefix = relative ? relative + "/" : "";
    const names = new Set([...files.keys()].filter(item => item.startsWith(prefix)).map(item => item.slice(prefix.length).split("/")[0]!));
    return [...names].sort().map(name => {
      const text = files.get(prefix + name);
      return text === undefined ? directory(path + "/" + name) : file(path + "/" + name, text);
    });
  }

  async read(path: string) {
    const { skill, files, relative } = await this.contents(path);
    if (relative !== skillFile && files.has(relative)) this.session.set(skill.name, skill);
    return files.get(relative);
  }

  async requireWritable(name: string) {
    if (SkillFiles.isReserved(name)) throw SkillError.reserved(name);
    if (!SkillFiles.isLocalName(name)) throw SkillError.invalidName();
    const { skills, conflicts } = await this.skills.catalog();
    if (conflicts.some(conflict => conflict.name === name && !conflict.selected)) throw SkillError.conflict(name);
    const selected = skills.find(skill => skill.name === name);
    const snapshot = this.session.get(name);
    if (snapshot && snapshot.owner.id !== selected?.owner.id) throw SkillError.conflict(name);
    if (selected && !selected.owner.writable) throw new Error(`skills/${name} is read-only. Copy it to a distinct name to customize.`);
    return selected;
  }

  private async save(skill: SkillSource, existing?: SkillSource) {
    const saved = await this.skills.upsert(skill, existing?.owner.id ?? userOwner.id, existing && skill.name);
    this.session.delete(skill.name);
    return saved;
  }

  async write(path: string, content: string) {
    const [, name = "", ...parts] = path.split("/");
    const relative = parts.join("/");
    const existing = await this.requireWritable(name);
    if (relative === skillFile) {
      await this.save({ ...SkillFiles.parse(content, name), resources: existing?.resources ?? {} }, existing);
      return;
    }
    if (!isSkillResourcePath(relative)) throw SkillError.invalidPackage();
    if (!existing) throw SkillError.missing(name);
    await this.save({ ...existing, resources: { ...existing.resources, [relative]: content } }, existing);
  }

  async mkdir(path: string) {
    if ((await this.info(path))?.kind !== "directory") throw new Error(`This operation isn't supported for ${path}.`);
  }

  async copy(from: string, to: string) {
    const [, source = "", ...rest] = from.split("/"), [, name = "", ...destination] = to.split("/");
    if (rest.length || destination.length) throw new Error(`Copy a whole skill folder: ${from}`);
    const skill = await this.entry(source);
    if (await this.requireWritable(name)) throw SkillError.exists(name);
    const saved = await this.save({ ...skill, name, owner: userOwner });
    Log.session.info(`bridge.fs.skill.copy source=${source} name=${saved.name} services=${saved.services.length} files=${Object.keys(saved.resources).length + 1}`);
  }

  async remove(path: string, recursive: boolean) {
    const [, name = "", ...parts] = path.split("/");
    const existing = await this.requireWritable(name);
    if (!existing) throw SkillError.missing(name);
    if (parts.length) throw new Error(`This operation isn't supported for ${path}.`);
    if (!recursive) throw new Error(`Directory is not empty: ${path}`);
    await this.skills.delete(existing);
    this.session.delete(name);
    Log.session.info(`bridge.fs.skill.delete name=${name}`);
  }
}

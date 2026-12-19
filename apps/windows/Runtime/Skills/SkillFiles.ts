import { FileError } from "@earendil-works/pi-durable/env";
import { isSkillResourcePath, MAXIMUM_SKILL_BYTES, MAXIMUM_SKILL_FILES, parseSkill, RESERVED_SKILL_NAMES, SKILL_NAME_RE } from "@openox/protocol/skills";

export type SkillOwner = { id: string; name: string; writable: boolean };
export type SkillSource = { name: string; description: string; instructions: string; services: string[]; resources: Record<string, string>; owner: SkillOwner };

export const systemOwner: SkillOwner = { id: "system", name: "System", writable: false };
export const userOwner: SkillOwner = { id: "user", name: "My Skills", writable: true };
export const skillFile = "SKILL.md";

export const SkillError = {
  invalidPackage: () => new Error("The skill package is invalid or too large."),
  conflict: (name: string) => new Error(`Choose a source for /${name} in Skills before using it.`),
  reserved: (name: string) => new Error(`The name /${name} is reserved for a bundled System skill. Copy it to a distinct name to customize.`),
  invalidName: () => new Error("User skill names must use lowercase kebab-case."),
  missing: (name: string) => new FileError("not_found", `No skill named /${name} exists.`, "skills/" + name),
  exists: (name: string) => new Error(`A skill named /${name} already exists.`),
  emptyDescription: () => new Error("Skill description cannot be empty."),
  emptyInstructions: () => new Error("Skill instructions cannot be empty."),
};

const byteLength = (text: string) => Buffer.byteLength(text);

export const SkillFiles = {
  isReserved: (name: string) => (RESERVED_SKILL_NAMES as readonly string[]).includes(name),

  isLocalName: (name: string) => SKILL_NAME_RE.test(name) && name.length <= 100,

  slug(raw: string) {
    const value = raw.trim().replace(/^\/+/, "").toLowerCase();
    return value.includes(":") ? "" : value.replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
  },

  parse(text: string, name: string, owner: SkillOwner = userOwner): SkillSource {
    if (!/^---\r?\n[\s\S]*?\r?\n---\r?\n/.test(text)) throw new Error("SKILL.md must start with frontmatter between two --- lines.");
    return { ...parseSkill(text, name), owner };
  },

  serialize({ name, description, services, instructions }: Pick<SkillSource, "name" | "description" | "services" | "instructions">) {
    const fields = [`name: ${name}`, `description: ${JSON.stringify(description.split(/\s+/).filter(Boolean).join(" "))}`, ...services.length ? [`services: ${services.join(", ")}`] : []];
    return `---\n${fields.join("\n")}\n---\n\n${instructions.trim()}\n`;
  },

  validate(skill: SkillSource) {
    const paths = Object.keys(skill.resources);
    const text = SkillFiles.serialize(skill);
    const size = Object.values(skill.resources).reduce((total, content) => total + byteLength(content), byteLength(text));
    if (!SkillFiles.isLocalName(skill.name) || !paths.every(isSkillResourcePath) || paths.length >= MAXIMUM_SKILL_FILES || size > MAXIMUM_SKILL_BYTES ||
      paths.some(path => paths.some(other => other.startsWith(path + "/")))) throw SkillError.invalidPackage();
    SkillFiles.parse(text, skill.name);
  },

  load(name: string, files: ReadonlyMap<string, string>, owner: SkillOwner): SkillSource {
    const text = files.get(skillFile);
    if (!text) throw SkillError.invalidPackage();
    const skill = { ...SkillFiles.parse(text, name, owner), resources: Object.fromEntries([...files].filter(([path]) => path !== skillFile)) };
    SkillFiles.validate(skill);
    return skill;
  },

  files(skill: SkillSource) { return new Map([[skillFile, SkillFiles.serialize(skill)], ...Object.entries(skill.resources)]); },
};

import { MAXIMUM_SKILL_BYTES, MAXIMUM_SKILL_FILES } from "@openox/protocol/skills";
import { encodePackageFiles, readPackageFiles } from "../Services/Repository/ServicePackage";
import { SkillFiles, skillFile, userOwner, type SkillSource } from "./SkillFiles";

export const maximumSkillPackageBytes = 1_048_576;
const invalid = () => new Error("This isn't a valid skill package.");

export const SkillPackageCodec = {
  encode(skill: SkillSource) {
    SkillFiles.validate(skill);
    const files = [...SkillFiles.files(skill)].sort(([a], [b]) => a < b ? -1 : 1);
    return encodePackageFiles(new Map(files.map(([path, text]) => [skill.name + "/" + path, Buffer.from(text)])), maximumSkillPackageBytes);
  },

  async decode(data: Buffer) {
    if (data.length > maximumSkillPackageBytes) throw new Error("This skill package is too large.");
    const files = await readPackageFiles(data, { files: MAXIMUM_SKILL_FILES, bytes: MAXIMUM_SKILL_BYTES }, invalid);
    const main = [...files.keys()].find(path => path.endsWith("/" + skillFile));
    const name = main?.split("/")[0] ?? "";
    if (main !== name + "/" + skillFile || !SkillFiles.isLocalName(name) || SkillFiles.isReserved(name)) throw new Error("This package doesn't contain a valid SKILL.md.");
    const decoder = new TextDecoder("utf-8", { fatal: true });
    const contents = new Map<string, string>();
    for (const [path, bytes] of files) {
      if (!path.startsWith(name + "/")) throw new Error("This skill package contains an unsafe path.");
      contents.set(path.slice(name.length + 1), decoder.decode(bytes));
    }
    return SkillFiles.load(name, contents, userOwner);
  },
};

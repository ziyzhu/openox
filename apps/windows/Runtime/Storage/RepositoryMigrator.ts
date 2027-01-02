import { rm } from "node:fs/promises";
import { repositoryServicePath, repositoryServiceIdentity, validateRepositoryPackage } from "@openox/protocol/repository";
import { SKILL_NAME_RE } from "@openox/protocol/skills";
import { atomicWrite, confined, exists, jsonWrite } from "./StorageRoot";
import { readRepositoryFile, repositorySkill } from "../Services/Repository/Repository+Validation";

const names: Record<string, string> = {
  "xiaohongshu.com:research": "xiaohongshu-research",
  "www.1point3acres.com:research": "1point3acres-research",
  "news.ycombinator.com:display": "hacker-news-display",
  "x.com:research": "x-research",
  "amazon.com:product-research": "product-research",
};

function migratedSkillName(domain: string, name: string) {
  return names[domain + ":" + name] ?? (domain + "-" + name).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 100).replace(/-$/, "");
}

export async function prepareRepositorySnapshot(root: string) {
  const current = await confined(root, "repository.json");
  const manifest = await exists(current) ? "repository.json" : await exists(await confined(root, "ox.json")) ? "ox.json" : undefined;
  if (!manifest) return;
  const raw = JSON.parse((await readRepositoryFile(root, manifest, 512_000)).toString("utf8"));
  if (raw?.version === 3 && manifest === "ox.json") await jsonWrite(current, raw);
  if (raw?.version !== 2) return;
  const { contentHash: _, ...fields } = raw;
  const migrated = validateRepositoryPackage({ ...fields, version: 3, skills: fields.skills ?? [] });
  if ("error" in migrated) throw new Error("Invalid legacy repository package.");
  const skills = new Set(migrated.skills);
  for (const id of migrated.services) {
    const servicePath = repositoryServicePath(id);
    const file = servicePath + "/service.json";
    const service = JSON.parse((await readRepositoryFile(root, file, 512_000)).toString("utf8"));
    if (service.skills === undefined) continue;
    if (!Array.isArray(service.skills)) throw new Error("Invalid legacy service skill declarations.");
    for (const entry of service.skills) {
      if (typeof entry?.name !== "string" || !SKILL_NAME_RE.test(entry.name)) throw new Error("Invalid legacy service skill name.");
      const serviceRoot = await confined(root, servicePath);
      const { skill, files } = await repositorySkill(serviceRoot, entry.name);
      const domain = repositoryServiceIdentity(id);
      const name = migratedSkillName(domain, entry.name);
      const instructions = skill.instructions.replaceAll("skills/system:", "skills/")
        .replaceAll("ox.service.repository.", "ox.repository.").replaceAll("ox.service.git.", "ox.repository.git.")
        .replaceAll("ox.app.serviceRepositories", "ox.app.repositories")
        .replace(/skills\/service:([a-z0-9.-]+):([a-z0-9-]+)\//g, (_source, host, old) => "skills/" + migratedSkillName(host, old) + "/");
      const dependencies = [...new Set([...skill.services, id.startsWith("ios:") ? id : domain])].sort().join(", ");
      files.set("skills/" + entry.name + "/SKILL.md", Buffer.from(`---\nname: ${name}\ndescription: ${JSON.stringify(skill.description)}\nservices: ${JSON.stringify(dependencies)}\n---\n${instructions}\n`));
      const destination = "skills/" + name;
      if (await exists(await confined(root, destination))) {
        const found = (await repositorySkill(root, name)).files;
        if (found.size !== files.size || [...files].some(([path, data]) => !found.get(destination + path.slice(("skills/" + entry.name).length))?.equals(data))) {
          throw new Error("The legacy repository contains conflicting skills.");
        }
      } else {
        for (const [path, data] of files) {
          await atomicWrite(await confined(root, destination + path.slice(("skills/" + entry.name).length)), data);
        }
      }
      skills.add(name);
      await rm(await confined(serviceRoot, "skills/" + entry.name), { recursive: true, force: true });
    }
    delete service.skills;
    await jsonWrite(await confined(root, file), service);
  }
  await jsonWrite(current, { ...migrated, skills: [...skills].sort() });
}

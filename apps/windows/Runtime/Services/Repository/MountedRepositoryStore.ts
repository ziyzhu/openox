import { realpath } from "node:fs/promises";
import { join } from "node:path";
import { confined, jsonWrite, profilePath, readJson } from "../../Storage/StorageRoot";
import { sameRepositoryPath } from "./Repository+Validation";

export type RepositoryRecord = { id: string; name: string; folder: string; origin?: string; commit?: string; enabled?: boolean; mount?: string; mountID?: string };
export type FolderGrant = { name: string; folder: string; id?: string };

const mountPattern = /^\/?mounts\/([^/]+)(?:\/(.*))?$/;

export class MountedRepositoryStore {
  private readonly path: string;

  constructor(profileRoot: string, private readonly bundledFolder: string, private readonly grants: () => readonly FolderGrant[]) {
    this.path = join(profileRoot, "windows-repositories.json");
  }

  records() {
    return readJson<RepositoryRecord[]>(this.path, [{ id: "builtin", name: "Built-in", folder: this.bundledFolder }]);
  }

  save(records: RepositoryRecord[], check?: () => void) {
    return jsonWrite(this.path, records, check);
  }

  mountID(mount: string) {
    return this.grants().find(grant => grant.name === /^\/?mounts\/([^/]+)/.exec(mount)?.[1])?.id;
  }

  async requireGrant(repo: RepositoryRecord) {
    if (!repo.mount) return;
    const { grant, path } = this.mounted(repo);
    if (!grant || !sameRepositoryPath(await realpath(grant.folder), grant.folder) ||
      !sameRepositoryPath(await confined(grant.folder, path), repo.folder) ||
      !this.grants().includes(grant)) throw new Error("Access to the repository’s mounted folder is unavailable.");
  }

  checkGrant(repo: RepositoryRecord) {
    if (!repo.mount) return;
    const { grant, path } = this.mounted(repo);
    if (!grant || !sameRepositoryPath(join(grant.folder, profilePath(path)), repo.folder)) {
      throw new Error("Access to the repository’s mounted folder is unavailable.");
    }
  }

  private mounted(repo: RepositoryRecord) {
    const [, name, path = ""] = mountPattern.exec(repo.mount ?? "") ?? [];
    return { grant: this.grants().find(item => item.name === name && (!repo.mountID || item.id === repo.mountID)), path };
  }
}

import type { Services } from "../Services/ServiceManager";
import type { ProfileCommands } from "./ProfileCommands";
import { ProfileRPCError, type Handlers } from "./ProfileRPC";

type FolderGrant = { id: string; name: string };
type FolderHost = {
  grants: () => Promise<FolderGrant[]>;
  mount: () => Promise<FolderGrant | undefined>;
  unmount: (id: string) => Promise<void>;
  mountedFolder: (path: string) => Promise<string>;
};

const refused = (message: string) => new ProfileRPCError(-32000, message);

export function folderRepositoryCommands(commands: ProfileCommands, services: Services, host: FolderHost): Handlers {
  const rows = async () => (await services.repositoryList()).repositories.map(({ id, name, provenance, enabled, state }) => ({ id, name, provenance, enabled, state,
    ...state === "failed" ? { error: "The repository could not be read." } : {} }));
  return {
    "files.list": commands.handler("files.list", async () => ({ folders: await host.grants(), unassignedFolders: [] })),
    "files.mount": commands.handler("files.mount", async () => {
      const folder = await host.mount();
      if (!folder) throw refused("No folder was chosen.");
      return { folder };
    }, true),
    "files.assign": commands.handler("files.assign", async ({ grantId }) => {
      if (!(await host.grants()).some(({ id }) => id === grantId)) throw refused("The folder is unavailable.");
      return {};
    }, true),
    "files.unmount": commands.handler("files.unmount", async ({ grantId }) => {
      await host.unmount(String(grantId));
      return {};
    }, true),
    "repositories.list": commands.handler("repositories.list", async () => ({ repositories: await rows() })),
    "repositories.connectFolder": commands.handler("repositories.connectFolder", async ({ path }, signal) => {
      const mount = String(path);
      const { id } = await services.connectMountedRepository(await host.mountedFolder(mount), signal, mount);
      const repository = (await rows()).find(row => row.id === id);
      if (!repository) throw refused("The repository is unavailable.");
      return { repository };
    }, true),
    "repositories.disconnectFolder": commands.handler("repositories.disconnectFolder", async ({ repositoryId }) => {
      const repository = (await rows()).find(row => row.id === repositoryId);
      if (repository?.provenance !== "mounted") throw refused("Choose a connected folder repository.");
      await services.removeRepository(repository.id);
      return {};
    }, true),
  };
}

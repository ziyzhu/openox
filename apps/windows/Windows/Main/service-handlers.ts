import { dialog, type BrowserWindow } from "electron";
import { randomUUID } from "node:crypto";
import { basename, extname, join } from "node:path";
import { HTMLView } from "../../Runtime/Canvas/HTMLView";
import { Secret } from "../../Runtime/Credentials/Secret";
import { noFileTransfer } from "../../Runtime/Services/MCP/RemoteMCPAttachments";
import { repositoryURL } from "../../Runtime/Services/Repository/Repository+Remote";
import type { Services } from "../../Runtime/Services/ServiceManager";
import type { Call, Calls, Conversation } from "../Shared/contracts";
import { atomicWrite } from "../../Runtime/Storage/StorageRoot";
import { title, type Workspace } from "./workspace";

export const serviceCalls = ["services", "serviceSearch", "serviceMCPConnect", "serviceRename", "serviceInspect", "actionPolicies", "actionPolicyEntries", "actionPolicy", "canvasService", "canvasClose", "serviceOpen", "serviceWebsiteAccounts", "serviceSaveWebsiteAccount", "serviceKey", "serviceAPICredential", "serviceConnectAPIAccount", "serviceConnectMCP", "serviceMCPAuthorization", "browserOpen", "serviceInvoke", "serviceImport", "serviceImportConfirm", "serviceExport", "serviceRemove", "serviceClearWebsiteData", "pagePreview", "pageInspect", "repositories", "repositoryList", "repositoryDetails", "repositoryConflicts", "repositoryResolve", "repositoryExportLocal", "repositorySetEnabled", "repositoryClone", "repositorySync", "repositoryAdd", "repositoryRemove", "secrets", "secretAdd", "secretShow", "secretUpdate", "secretMap", "secretAccess", "secretRemove"] as const satisfies readonly Call[];
export type ServiceCall = typeof serviceCalls[number];

const canvasClosures = new Map<string, number>();

export interface ServiceHost {
  readonly workspace: Workspace;
  readonly switching: unknown;
  readonly closing: boolean;
  readonly root: string;
  readonly smoke: boolean;
  readonly resourceURLs: Map<string, { data: Buffer; type: string; scope: Workspace; canvas: boolean }>;
  serviceProposal?: { token: string; scope: Workspace; source: Awaited<ReturnType<Services["prepareImport"]>> };
  window(): BrowserWindow | undefined;
  confirm(title: string, message: string, action?: string): Promise<boolean>;
  chooseFolder(text: string): Promise<string | undefined>;
  emitConversation(value: Conversation): void;
}

export async function proposeService(host: ServiceHost, path: string, folder: boolean) {
  const scope = host.workspace;
  host.serviceProposal = undefined;
  if (!folder && extname(path).toLowerCase() !== ".service") throw new Error("Choose an Ox .service package.");
  const source = await scope.services.prepareImport(path, folder);
  if (scope !== host.workspace) throw new Error("The Profile changed. Open the service again.");
  const token = randomUUID();
  host.serviceProposal = { token, scope, source };
  return { token, service: source.view, replacing: source.replacing, source: basename(path) };
}

export function serviceHandlers(host: ServiceHost): { [K in ServiceCall]: (input: Calls[K][0]) => Promise<Calls[K][1]> } {
  return {
  services: async () => host.workspace.services.list(),
  serviceSearch: async ({ query }) => host.workspace.services.search(query),
  serviceMCPConnect: ({ id, signIn }) => host.workspace.services.connectMCP(id, signIn),
  serviceRename: async ({ id, name }) => {
    const scope = host.workspace;
    await scope.services.renameService(scope.services.get(id), name, () => {
      if (host.workspace !== scope || host.switching || host.closing) throw new Error("The Profile changed while renaming the service.");
    });
  },
  actionPolicies: async () => host.workspace.services.policySelections(),
  actionPolicyEntries: async ({ service }) => host.workspace.services.policyEntries(service),
  actionPolicy: ({ service, action, value, builtIn }) => host.workspace.services.actionPolicy(service, action, value, builtIn),
  canvasService: async ({ token, name, args }) => {
    const resource = host.resourceURLs.get(token);
    const closures = canvasClosures.get(token);
    const live = () => canvasClosures.get(token) === closures && !!resource?.canvas && resource.scope === host.workspace && !host.switching && !host.closing && host.resourceURLs.get(token) === resource;
    if (!resource || !live()) throw new Error("Canvas capability expired");
    return new HTMLView(resource.scope.services, host.window, live, token).call(name, args);
  },
  canvasClose: async ({ token }) => {
    canvasClosures.set(token, (canvasClosures.get(token) ?? 0) + 1);
    host.workspace.services.closeWebConversations({ kind: "canvas", id: token });
  },
  serviceOpen: ({ id }) => host.workspace.services.openService(id),
  serviceInspect: ({ id, conversation }) => host.workspace.services.inspectService(id, conversation),
  serviceWebsiteAccounts: ({ id }) => host.workspace.services.websiteAccounts(id),
  serviceSaveWebsiteAccount: ({ id, destination, name, username, password }) => {
    const scope = host.workspace;
    const check = () => {
      if (scope !== host.workspace || host.switching || host.closing) throw new Error("The Profile changed.");
    };
    check();
    return scope.services.saveWebsiteAccount(id, destination, title(name), username, password, check);
  },
  serviceKey: async ({ id, key, username }) => {
    const scope = host.workspace;
    if (!key && scope.services.get(id).view.kind === "api" && (await scope.services.apiCredentialInfo(id)).mode === "oauth2") {
      if (!await host.confirm("Disconnect account?", "Remove the saved authorization from this PC?", "Disconnect") || scope !== host.workspace) return;
    }
    await scope.services.credential(id, key, username, () => {
      if (host.workspace !== scope || host.switching || host.closing) throw new Error("The Profile changed during MCP credential setup.");
    });
  },
  serviceAPICredential: ({ id }) => host.workspace.services.apiCredentialInfo(id),
  serviceConnectAPIAccount: ({ id }) => {
    const scope = host.workspace;
    return scope.services.connectAPIAccount(id, () => {
      if (scope !== host.workspace || host.switching || host.closing) throw new Error("The Profile changed during API account sign-in.");
    });
  },
  serviceConnectMCP: input => {
    const scope = host.workspace;
    const expected = input.replace ? scope.services.get(input.replace) : undefined;
    return scope.services.addMCP(input, { expected, check: () => {
      if (host.workspace !== scope || host.switching || host.closing) throw new Error("The Profile changed. Open the service settings again.");
    } });
  },
  serviceMCPAuthorization: ({ id, clear }) => {
    const scope = host.workspace;
    return scope.services.mcpAuthorization(id, clear, () => {
      if (host.workspace !== scope || host.switching || host.closing) throw new Error("The Profile changed during MCP sign-out.");
    });
  },
  browserOpen: async ({ url }) => host.workspace.services.openBrowser(url),
  serviceInvoke: async ({ id, action, args, conversation, session, pageUrl }) => {
    const scope = host.workspace;
    if (scope.services.get(id).view.kind === "api" && (host.switching || host.closing)) throw new Error("Wait for the Profile to become available.");
    return scope.services.call(id, action, args, conversation
      ? (title, message, payload) => scope.tools.approve(conversation, title, message, payload)
      : async (title, message, payload) => {
        const answer = await dialog.showMessageBox(host.window()!, { title, message, type: "question",
          detail: payload === undefined ? undefined : JSON.stringify(payload, null, 2).slice(0, 8000), buttons: ["Deny", "Allow"], defaultId: 0, cancelId: 0 });
        if (answer.response !== 1) throw new Error("Action denied");
      }, undefined, { session, pageUrl }, undefined, undefined, conversation ? { ...noFileTransfer, owner: { kind: "conversation", id: conversation } } : undefined);
  },
  serviceImport: async ({ folder }) => {
    const scope = host.workspace;
    const path = host.smoke ? join(host.root, folder ? "service-preview" : "service-preview.service") :
      (await dialog.showOpenDialog(host.window()!, folder
        ? { title: "Choose Service Folder", properties: ["openDirectory"] }
        : { title: "Open Ox Service Package", properties: ["openFile"], filters: [{ name: "Ox Services", extensions: ["service"] }] })).filePaths[0];
    return path && scope === host.workspace ? proposeService(host, path, !!folder) : null;
  },
  serviceImportConfirm: async ({ token }) => {
    const proposal = host.serviceProposal;
    if (proposal?.token !== token || proposal.scope !== host.workspace || host.switching) throw new Error("Open the service preview again before installing.");
    host.serviceProposal = undefined;
    return proposal.scope.services.importService(proposal.source);
  },
  serviceExport: async ({ id }) => {
    const scope = host.workspace;
    const { name, bytes } = await scope.services.exportService(id);
    const path = host.smoke ? join(host.root, "service-export.service") :
      (await dialog.showSaveDialog(host.window()!, { title: "Export Service Package", defaultPath: name,
        filters: [{ name: "Ox Services", extensions: ["service"] }] })).filePath;
    if (!path || scope !== host.workspace) return false;
    if (extname(path).toLowerCase() !== ".service") throw new Error("Save the package with a .service extension.");
    await atomicWrite(path, bytes);
    return true;
  },
  serviceClearWebsiteData: async ({ id }) => {
    const scope = host.workspace;
    if (!await host.confirm("Clear website data?", `Removes cookies, cache, and stored data for ${scope.services.serviceName(scope.services.get(id).view)}. You may need to log in again.`, "Clear Data") ||
      scope !== host.workspace || host.switching || host.closing) return false;
    await scope.services.clearWebsiteData(id);
    return true;
  },
  pagePreview: ({ conversation, page, image }) => host.workspace.services.pagePreview(conversation, page, image),
  pageInspect: async ({ conversation, page }) => host.workspace.services.showLivePage(conversation, page),
  serviceRemove: async ({ id, conversation }) => {
    const scope = host.workspace;
    const expected = scope.services.get(id);
    if (!await host.confirm(expected.view.kind === "mcp" ? "Remove MCP server?" : "Remove service?", scope.services.serviceName(expected.view), "Remove") ||
        scope !== host.workspace || host.switching || host.closing) return false;
    const check = () => {
      if (scope !== host.workspace || host.switching || host.closing) throw new Error("The Profile changed.");
    };
    await scope.services.remove(id, { expected, disconnectRemoteMCP: true, check });
    if (conversation && (expected.view.kind === "mcp" || !scope.services.list().some(service => service.id === id)) &&
        await scope.conversations.visible(conversation)) {
      const value = await scope.conversations.changeService(conversation, id, false, check);
      host.emitConversation(value);
    }
    return true;
  },
  repositories: () => host.workspace.services.repositories(),
  repositoryList: async () => {
    const scope = host.workspace;
    const { repositories } = await scope.services.repositoryList();
    return { repositories: await Promise.all(repositories.map(async ({ id, enabled }) => ({ id, enabled, ...await scope.services.repositoryDetails(id) }))) };
  },
  repositoryDetails: ({ id }) => host.workspace.services.repositoryDetails(id),
  repositoryConflicts: async () => (await host.workspace.services.repositoryConflicts()).conflicts,
  repositoryResolve: async ({ service, repository }) => {
    const scope = host.workspace;
    await scope.services.resolveRepositoryConflict(service, repository, new Set(), () => {
      if (scope !== host.workspace || host.switching || host.closing) throw new Error("The Profile changed.");
    });
  },
  repositoryExportLocal: async () => {
    const scope = host.workspace;
    const { filePath, canceled } = await dialog.showSaveDialog(host.window()!, { title: "Export Local Repository",
      defaultPath: "Local Repository.zip", filters: [{ name: "ZIP archive", extensions: ["zip"] }] });
    const check = () => {
      if (scope !== host.workspace || host.switching || host.closing) throw new Error("The Profile changed.");
    };
    if (canceled || !filePath) return false;
    check();
    const archive = await scope.services.exportLocalRepository(check);
    await atomicWrite(extname(filePath).toLowerCase() === ".zip" ? filePath : filePath + ".zip", archive, check);
    return true;
  },
  repositorySetEnabled: async ({ id, enabled, service }) => {
    const scope = host.workspace;
    await scope.services.setRepositoryEnabled(id, enabled, service, () => {
      if (scope !== host.workspace || host.switching || host.closing) throw new Error("The Profile changed.");
    });
  },
  repositoryClone: async ({ origin, token, commit }) => {
    const scope = host.workspace;
    const url = repositoryURL(origin);
    const { response } = await dialog.showMessageBox(host.window()!, { title: "Connect Git repository?", message: "Connect only repositories you trust.",
      detail: url.href, buttons: ["Cancel", "Connect"], defaultId: 0, cancelId: 0, type: "question" });
    if (response === 1 && host.workspace === scope && !host.switching) await scope.services.connectRepository(url, commit, token.trim() || undefined);
  },
  repositorySync: async ({ id }) => {
    const scope = host.workspace;
    if (!await host.confirm("Sync repository?", "Remote sync replaces the downloaded snapshot, including local edits.", "Sync") || scope !== host.workspace || host.switching) throw new Error("Repository sync canceled.");
    await scope.services.syncRepository(id);
  },
  repositoryAdd: async () => {
    const scope = host.workspace;
    const folder = await host.chooseFolder("Add Repository Folder");
    if (!folder || scope !== host.workspace || host.switching) return false;
    const { response } = await dialog.showMessageBox(host.window()!, { title: "Add repository?", message: "Add this repository only if you trust its services.",
      detail: folder, buttons: ["Cancel", "Add"], defaultId: 0, cancelId: 0, type: "question" });
    if (response !== 1 || scope !== host.workspace || host.switching) return false;
    return scope.services.addRepository(folder, () => {
      if (scope !== host.workspace || host.switching || host.closing) throw new Error("The Profile changed.");
    });
  },
  repositoryRemove: async ({ id }) => {
    const scope = host.workspace;
    if (!await host.confirm("Disconnect repository?", "This disconnects the repository from Ox. Its files, website logins, and data are kept. Delete the folder only when you no longer need it.", "Disconnect") || scope !== host.workspace || host.switching) return false;
    await scope.services.removeRepository(id, () => {
      if (scope !== host.workspace || host.switching || host.closing) throw new Error("The Profile changed.");
    });
    return true;
  },
  secrets: () => host.workspace.providers.vault.secrets(),
  secretAdd: async ({ key, type, domain, fields }) => {
    const { vault } = host.workspace.providers;
    Secret.checkKey(key);
    const address = domain?.trim().toLowerCase();
    const url = address ? URL.parse(address.includes("://") ? address : "https://" + address) : undefined;
    if (address && !url?.hostname) throw new Error("Enter a website or service domain such as example.com");
    if ((await vault.secrets()).some(item => item.id === key)) throw new Error("A secret with this key already exists");
    const serviceID = url ? `${type === "account" ? "web" : "api"}:${url.hostname}` : undefined;
    await vault.saveSecret(key, { name: Secret.displayName(type, serviceID, key, fields), fields: Secret.values(type, fields), serviceID });
  },
  secretShow: ({ id }) => host.workspace.providers.vault.secretFields(id),
  secretUpdate: ({ id, fields }) => host.workspace.providers.vault.updateSecret(id, fields),
  secretMap: ({ id, type, fields }) => host.workspace.providers.vault.mapSecret(id, type, fields),
  secretAccess: ({ id, consumer, value }) => host.workspace.providers.vault.setSecretAccess(id, consumer, value),
  secretRemove: async ({ id }) => {
    if (!await host.confirm("Delete this secret?", "This secret will be permanently deleted.")) return false;
    await host.workspace.providers.vault.removeSecret(id);
    return true;
  },
  };
}

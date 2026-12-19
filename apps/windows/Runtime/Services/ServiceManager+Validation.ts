import { validateRepositoryManifest } from "@openox/protocol/manifest";
import { repositoryServiceIdentity, repositoryServiceKind } from "@openox/protocol/repository";
import { validateInstaller } from "./API/APIService";
import { serviceText } from "./Repository/ServicePackage";
import { mcpManifest } from "./ServiceManager+Decoding";

export async function validateDraft(raw: unknown, installer: string, expectedID?: string) {
  const result = validateRepositoryManifest(raw);
  if (!result.ok) throw new Error(result.errors.join("\n"));
  const manifest = result.manifest;
  if (expectedID && (manifest.kind === "api" ? "api:" : "web:") + manifest.domain !== expectedID) {
    throw new Error("The manifest identity does not match the Local service directory.");
  }
  await validateInstaller(installer, manifest);
  return manifest;
}

export async function validateServiceSource(id: string, files: Map<string, Buffer>) {
  const manifest = serviceText(files, "service.json");
  let raw: Record<string, unknown>;
  try { raw = JSON.parse(manifest); }
  catch { throw new Error("The Local service manifest is not valid JSON."); }
  const kind = repositoryServiceKind(id);
  if (kind === "ios") throw new Error("Native services cannot be edited in Local.");
  if (kind === "mcp") mcpManifest(repositoryServiceIdentity(id), raw);
  else await validateDraft(raw, serviceText(files, "actions.js"), id);
}

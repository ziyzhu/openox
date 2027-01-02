import { FileStore } from "../Files/FileStore";
import { newID } from "../Storage/StorageRoot";

function versionedFileName(name: string) {
  const dot = name.lastIndexOf(".");
  const stem = (dot > 0 ? name.slice(0, dot) : name).slice(0, 80);
  const version = `${stem.startsWith(".") ? "File" : stem}-${newID()}`;
  return dot > 0 ? version + name.slice(dot).slice(0, 33) : version;
}

export async function importName(suggestedName: string, free: (name: string) => Promise<boolean>) {
  if (await free(suggestedName)) return suggestedName;
  for (const candidate of FileStore.numberedFilenames(suggestedName)) if (await free(candidate)) return candidate;
  return versionedFileName(suggestedName);
}

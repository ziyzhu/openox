import { readFile } from "node:fs/promises";
import { join, sep } from "node:path";
import { ROOT, runCheck } from "../../../lib.ts";

const reviewed = new Map([
  ["apps/ios/Platform/AppAudioSession.swift", 1],
  ["apps/ios/Platform/UserInputModal.swift", 1],
  ["apps/ios/Runtime/Services/IOSFolderPicker.swift", 1],
  ["apps/ios/Runtime/Services/Native/MessageComposer.swift", 1],
  ["apps/ios/Runtime/Services/OAuthWebLogin.swift", 2],
  ["apps/ios/ShareExtension/ShareViewController.swift", 4],
  ["apps/macos/Runtime/Services/Native/LocationProvider.swift", 1],
  ["apps/macos/Runtime/Services/OAuthWebLogin.swift", 1],
  ["apps/shared/Client/Features/Conversation/MermaidDiagramView.swift", 1],
  ["apps/shared/Client/Features/Files/WebSnapshot.swift", 1],
  ["apps/shared/Client/UI/WebPageMountCoordinator.swift", 1],
  ["apps/shared/Diagnostics/LogFile.swift", 1],
  ["apps/shared/Runtime/Agent/Connection/RemoteAgentClient.swift", 1],
  ["apps/shared/Runtime/Canvas/HTMLView.swift", 1],
  ["apps/shared/Runtime/Conversations/Conversation.swift", 2],
  ["apps/shared/Runtime/Conversations/ConversationAssistantStream.swift", 1],
  ["apps/shared/Runtime/Conversations/ConversationInteractionGate.swift", 2],
  ["apps/shared/Runtime/Durable/DurableRuntime.swift", 4],
  ["apps/shared/Runtime/Files/FileMutationCoordinator.swift", 1],
  ["apps/shared/Runtime/ModelProviders/ProviderAuthenticationSession.swift", 1],
  ["apps/shared/Runtime/OnceContinuation.swift", 2],
  ["apps/shared/Runtime/Profile/ProfileRepositorySaveGate.swift", 1],
  ["apps/shared/Runtime/RPC/ProfileRPC.swift", 1],
  ["apps/shared/Runtime/Services/MCP/RemoteMCPClient.swift", 2],
  ["apps/shared/Runtime/Services/ServiceManager.swift", 1],
  ["apps/shared/Runtime/Services/Web/BrowserEventLog.swift", 1],
  ["apps/shared/Runtime/Services/Web/BrowserSessionEvaluation.swift", 2],
  ["apps/shared/Runtime/Services/Web/BrowserSessionStore.swift", 1],
  ["apps/shared/Runtime/Services/Web/PublicWeb/Defuddle.swift", 1],
  ["apps/shared/Runtime/Services/Web/PublicWeb/WebFetchClient.swift", 1],
  ["apps/shared/Runtime/Services/Web/ServiceActionScheduler.swift", 1],
  ["apps/shared/Runtime/Services/Web/ServiceAuthentication.swift", 1],
  ["apps/shared/Runtime/Services/Web/ServiceHandoffSession.swift", 1],
  ["apps/shared/Runtime/Services/Web/ServiceNavigation.swift", 2],
  ["apps/shared/Runtime/VM/VirtualMachine.swift", 1],
]);
const bridge = /\bwith(?:Checked|Unsafe)(?:Throwing)?Continuation\b/g;
const rule = "resume a raw continuation only from code Ox owns, behind a take-once guard; bridge framework callbacks, which can complete twice or never, with withOnceContinuation or withOnceThrowingContinuation";

export async function check(): Promise<string> {
  const failures: string[] = [];
  const seen = new Set<string>();
  let total = 0;
  for await (const scanned of new Bun.Glob("apps/**/*.swift").scan(ROOT)) {
    const file = scanned.split(sep).join("/");
    const count = (await readFile(join(ROOT, file), "utf8")).match(bridge)?.length ?? 0;
    if (count === 0) continue;
    seen.add(file);
    total += count;
    const allowed = reviewed.get(file) ?? 0;
    if (count > allowed) failures.push(`${file}: ${count} raw continuation bridges, ${allowed} reviewed; ${rule}, then record the reviewed count`);
    if (count < allowed) failures.push(`${file}: ${count} raw continuation bridges, ${allowed} recorded; lower the recorded count`);
  }
  for (const file of reviewed.keys()) {
    if (!seen.has(file)) failures.push(`${file}: no raw continuation bridges remain; remove it from the reviewed list`);
  }
  if (failures.length) throw new Error(`Continuation bridge checks failed:\n${failures.join("\n")}`);
  return `continuation bridges ${total} reviewed`;
}

if (import.meta.main) await runCheck(check);

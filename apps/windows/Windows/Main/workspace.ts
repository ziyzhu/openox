import type { Conversations } from "../../Runtime/Conversations/ConversationManager";
import type { Schedules } from "../../Runtime/Schedules/Schedules";
import type { Services } from "../../Runtime/Services/ServiceManager";
import type { ConnectionAccess } from "../../Platform/Models/ConnectionAccess";
import type { ModelChoice, Profile, Snapshot } from "../Shared/contracts";
import type { Providers } from "./providers";
import type { Requests, WindowsTools } from "./tools";

export type Device = { selectedModel?: ModelChoice; mounts: Snapshot["mounts"] };
export type Workspace = { profile: Profile; providers: Providers; services: Services; tools: WindowsTools; conversations: Conversations; schedules: Schedules;
  device: Device; requests: Requests; connectionAccess: ConnectionAccess;
  paths: { settings: string; logs: string } };

export const applicationModelID = "ai.openox.windows";

export const title = (value: string) => value.trim().replace(/\s+/gu, " ").slice(0, 120);

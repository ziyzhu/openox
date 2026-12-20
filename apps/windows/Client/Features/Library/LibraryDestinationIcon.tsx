import { Bell, Brain, Calendar, CircleUserRound, Code, Command, Copy, FileSearch, Folder, GalleryVerticalEnd, Globe2, HeartPulse, Laptop, LayoutGrid, ListChecks, MapPin, MessageSquare, MessagesSquare, type LucideIcon } from "lucide-react";

const icons = {
  services: LayoutGrid, fileLibrary: Copy, skills: Command, memory: Brain, conversations: MessagesSquare, web: Globe2, files: Folder, help: FileSearch,
  location: MapPin, notifications: Bell, calendar: Calendar, reminders: ListChecks, messages: MessageSquare, contacts: CircleUserRound, health: HeartPulse,
  device: Laptop, code: Code, widgets: GalleryVerticalEnd,
} satisfies Record<string, LucideIcon>;
type OxActionIconKind = keyof typeof icons;

const devices = new Set<string>(["location", "notifications", "calendar", "reminders", "messages", "contacts", "health", "files"] satisfies OxActionIconKind[]);
const namespaces: Record<string, OxActionIconKind> = {
  app: "device", provider: "device", secret: "device", native: "device", service: "services", artifact: "fileLibrary", skill: "skills", memory: "memory",
  conversation: "conversations", user: "conversations", web: "web", fs: "files", vision: "files", output: "files", help: "help", widget: "widgets",
};

export function iconKind(action: string): OxActionIconKind {
  const device = /^ox\.service\.invoke\((?:ios|device):([^:)]+)/.exec(action)?.[1];
  if (device) return devices.has(device) ? device as OxActionIconKind : "device";
  return namespaces[/^ox\.(\w+)/.exec(action)?.[1] ?? ""] ?? "code";
}

export function OxActionIcon({ action, size }: { action: string; size: number }) {
  const Glyph = icons[iconKind(action)];
  return <Glyph size={size} aria-hidden="true" />;
}

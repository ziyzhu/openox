import { shell } from "electron";
import { validateAgainstSchema } from "@openox/protocol/manifest";
import { randomUUID } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { atomicWrite, confined, exists } from "../../Storage/StorageRoot";
import { Log } from "../../../Diagnostics/Logging";
import type { ServiceCaller, ServiceOrigin } from "../Service";
import { NotificationProvider } from "./NotificationProvider";


export type LocationPoint = { latitude: number; longitude: number };
export interface LocationService {
  current(): Promise<LocationPoint & Record<string, unknown>>;
  openPlace(point: string, mode?: string): Promise<unknown>;
  places(query: string, limit: number, nearby?: { center: LocationPoint; radius: number }): Promise<unknown[]>;
}

export class NativeServiceOperations {
  private readonly notifications: NotificationProvider;

  constructor(private readonly eventsFolder: string, private readonly profileFolder: string, profileRoot: string, log: (event: string, data?: object) => void,
    private readonly location: LocationService, openConversation: (id?: string) => void) {
    this.notifications = new NotificationProvider(profileRoot, log, openConversation);
  }

  restore() { return this.notifications.restore(); }

  close() { this.notifications.close(); }

  async perform(origin: ServiceOrigin, actionID: string, args: unknown, conversation?: string, choose?: ServiceCaller["choose"]) {
    const definition = origin.deviceActions?.find(item => item.id === actionID);
    if (!definition) throw new Error("Device action is unavailable");
    const input = validateAgainstSchema(definition.inputSchema, args ?? {});
    if (!input.ok) throw new Error("Invalid device action arguments. " + input.errors.join(" "));
    const result = await this.invoke(origin.view.id, actionID, args, conversation, choose);
    if (definition.outputSchema) {
      const output = validateAgainstSchema(definition.outputSchema, result);
      if (!output.ok) throw new Error("Invalid device action result. " + output.errors.join(" "));
    }
    return result;
  }

  private async recipients(queries: string[]) {
    const resolved: string[] = [];
    for (const query of queries) {
      if (query.includes("@") || /^[+0-9 ()\-.]+$/.test(query) && (query.match(/\d/g)?.length ?? 0) >= 5) { resolved.push(query); continue; }
      const numbers = [...new Set((await this.contacts(query, {})).flatMap(contact => contact.phones))];
      if (numbers.length === 1) resolved.push(numbers[0]!);
      else Log.session.info(`message.resolve numbers=${numbers.length} ambiguous; leaving recipient for the user to pick`);
    }
    return resolved;
  }

  private async invoke(id: string, action: string, input: unknown, conversation?: string, choose?: ServiceCaller["choose"]) {
    const args = input as Record<string, unknown> | undefined;
    const options = (args?.options ?? args ?? {}) as Record<string, unknown>;
    const uid = randomUUID();
    const text = (key: string) => String(options[key] ?? "");
    if (id === "device:calendar" || id === "device:reminders") {
      const reminder = id === "device:reminders";
      const startValue = options.start ?? options.due ?? options.dueAt;
      const start = startValue ? new Date(String(startValue)) : new Date();
      const end = options.end ? new Date(String(options.end)) : new Date(start.valueOf() + 3600000);
      const title = text("title");
      if (!title || !Number.isFinite(start.valueOf()) || !Number.isFinite(end.valueOf())) throw new Error("Enter a title and valid date");
      const stamp = (date: Date) => date.toISOString().replace(/[-:]|\.\d+/g, "");
      const value = (str: string) => str.replace(/\\/g, "\\\\").replace(/\r?\n/g, "\\n").replace(/[;,]/g, "\\$&");
      const file = join(this.eventsFolder, uid + ".ics");
      const entry = reminder ? "VTODO" : "VEVENT";
      const name = reminder ? "DUE" : "DTSTART";
      await atomicWrite(file, ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//OpenOx//Windows//EN", "BEGIN:" + entry,
        "UID:" + uid, "DTSTAMP:" + stamp(new Date()), ...(!reminder || startValue ? [name + ":" + stamp(start)] : []), ...(reminder ? [] : ["DTEND:" + stamp(end)]),
        "SUMMARY:" + value(title), "DESCRIPTION:" + value(text("notes")), "LOCATION:" + value(text("location")),
        "END:" + entry, "END:VCALENDAR", ""].join("\r\n"));
      const error = await shell.openPath(file);
      if (error) throw new Error(error);
      return reminder ? { id: uid, title, due: startValue ? start.toISOString() : null, disposition: "opened" } : { id: uid, start: start.toISOString(), end: end.toISOString(), title, disposition: "opened" };
    }
    if (id === "device:messages") {
      const queries = (Array.isArray(options.to) ? options.to : [options.to]).flatMap(value => typeof value === "string" && value.trim() ? [value.trim()] : []);
      const recipients = await this.recipients(queries);
      const body = (text("body") || text("message")).trim();
      const open = "Open Messages";
      const answer = await choose?.(queries.length ? "Message " + queries.join(", ") : "Send a message", body, [open, "Not now"]);
      if (answer !== undefined && answer !== open) return { disposition: "cancelled" };
      const scheme = recipients.some(recipient => recipient.includes("@")) ? "mailto:" : "sms:";
      await shell.openExternal(scheme + recipients.map(encodeURIComponent).join(",") + "?body=" + encodeURIComponent(body));
      Log.session.info(`bridge.message.compose recipients=${recipients.length} disposition=opened`);
      return { disposition: "opened" };
    }
    if (id === "device:location") {
      if (action === "current") return this.location.current();
      if (action === "openInMaps") return this.location.openPlace(text("placeID"), text("directionsMode"));
      if (action === "resolve") return this.location.places(text("query"), Number(options.limit ?? 5));
      if (action === "searchNearby") return this.location.places(text("query"), Number(options.limit ?? 10),
        { center: await this.location.current(), radius: Number(options.radiusMeters ?? 15000) });
      throw new Error("Open the destination in your map application for directions.");
    }
    if (id === "device:contacts") return this.contacts(args?.query, options);
    if (id === "device:notifications") return this.notifications.invoke(action, uid, text, options, conversation);
    throw new Error("Device capability is unavailable");
  }

  private async contacts(query: unknown, options: Record<string, unknown>) {
    const name = String(query ?? options.query ?? "").toLowerCase();
    const home = join(this.profileFolder, "Contacts");
    if (!(await exists(home))) return [];
    const contacts = [];
    for (const file of await readdir(home, { withFileTypes: true })) {
      if (!file.isFile() || !file.name.endsWith(".vcf")) continue;
      const data = await readFile(await confined(home, file.name), "utf8");
      for (const card of data.split(/BEGIN:VCARD/i)) {
        const title = /^FN:(.*)$/im.exec(card)?.[1]?.trim();
        if (!title || (name && !title.toLowerCase().includes(name))) continue;
        contacts.push({ name: title, emails: [...card.matchAll(/^EMAIL[^:]*:(.*)$/igm)].map(row => row[1]!.trim()),
          phones: [...card.matchAll(/^TEL[^:]*:(.*)$/igm)].map(row => row[1]!.trim()) });
      }
    }
    return contacts;
  }
}

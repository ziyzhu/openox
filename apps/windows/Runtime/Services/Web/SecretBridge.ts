import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { Cookie, Session } from "electron";
import { credentialDomain } from "./SecretRequestGuard";

export type SecretDocument = { documentID: string; contextID: string; sessionID: string; origin: string };
type SecretValue = string | Record<string, string>;
type SecretReply = { id: number; value: SecretValue } | { id: number; error: string };
const cookieCommits = new WeakMap<Session, Promise<void>>();

export async function copyProtectedSiteCookies(saved: Session, isolated: Session, serviceDomain: string, signal: AbortSignal) {
  const domain = credentialDomain(serviceDomain);
  if (isolated.isPersistent() || saved === isolated) throw new Error("Protected sign-in needs a fresh browser session.");
  const keyOf = (cookie: Cookie) => JSON.stringify([cookie.domain, cookie.path, cookie.name]);
  const scope = async (partition: Session, operation?: AbortSignal) => {
    operation?.throwIfAborted();
    const cookies = await partition.cookies.get({ domain });
    operation?.throwIfAborted();
    return new Map(cookies.flatMap(cookie => {
      const host = cookie.domain?.replace(/^\./, "");
      if (!host || host !== domain && !host.endsWith("." + domain) || cookie.expirationDate !== undefined && cookie.expirationDate <= Date.now() / 1000) return [];
      return [[keyOf(cookie), cookie] as const];
    }));
  };
  const urlFor = (cookie: Cookie) => {
    const url = new URL("https://" + cookie.domain!.replace(/^\./, ""));
    url.pathname = cookie.path ?? "/";
    return url.href;
  };
  const write = async (partition: Session, cookie: Cookie) => {
    const { domain, path, name, value, secure, httpOnly, sameSite, expirationDate } = cookie;
    await partition.cookies.set({ url: urlFor(cookie), domain: cookie.hostOnly ? undefined : domain, path, name, value, secure, httpOnly, sameSite, expirationDate });
  };
  const initial = await scope(saved, signal);
  for (const cookie of initial.values()) {
    signal.throwIfAborted();
    await write(isolated, cookie);
  }
  return (accept: (cookie: Cookie) => boolean, authorize: (prompt: boolean) => Promise<void>, check: () => void) => {
    const previous = cookieCommits.get(saved) ?? Promise.resolve();
    const next = previous.catch(() => {}).then(async () => {
      const changed = await scope(isolated, signal);
      await authorize(true);
      const current = await scope(saved, signal);
      const updates = [...changed].filter(([key, cookie]) => accept(cookie) && !isDeepStrictEqual(cookie, initial.get(key)));
      if ([...initial].some(([key, cookie]) => cookie.secure && cookie.httpOnly && !changed.has(key) && current.has(key)) ||
        updates.some(([key, cookie]) => !isDeepStrictEqual(current.get(key), initial.get(key)) && !isDeepStrictEqual(current.get(key), cookie))) {
        throw new Error("The saved website session changed. Continue sign-in in the live Browser.");
      }
      const writes = updates.filter(([key, cookie]) => !isDeepStrictEqual(current.get(key), cookie));
      const additions = writes.filter(([key]) => !current.has(key));
      const overlaps = await Promise.all(additions.map(([, cookie]) => saved.cookies.get({ url: urlFor(cookie), name: cookie.name })));
      if (overlaps.some(entries => entries.length) || additions.some(([, cookie]) => writes.filter(([, entry]) => entry.name === cookie.name).length > 1)) {
        throw new Error("The website uses overlapping session cookies. Continue sign-in in the live Browser.");
      }
      await authorize(false);
      const latest = await scope(saved, signal);
      if (writes.some(([key]) => !isDeepStrictEqual(current.get(key), latest.get(key)))) {
        throw new Error("The saved website session changed. Continue sign-in in the live Browser.");
      }
      check();
      const outcomes = await Promise.allSettled(writes.map(([, cookie]) => write(saved, cookie)));
      let failure: unknown;
      try {
        if (outcomes.some(result => result.status === "rejected")) {
          throw new Error("Windows could not update the website’s session cookies. Continue sign-in in the live Browser.");
        }
        await authorize(false);
        signal.throwIfAborted();
        return;
      } catch (error) { failure = error; }
      const restored = await Promise.allSettled(writes.map(async ([key, cookie], index) => {
        if (outcomes[index]?.status !== "fulfilled") return true;
        const live = await scope(saved);
        if (!isDeepStrictEqual(live.get(key), cookie)) return true;
        const before = current.get(key);
        if (before) await write(saved, before);
        else {
          const url = urlFor(cookie);
          const entries = await saved.cookies.get({ url, name: cookie.name });
          if (entries.length !== 1 || keyOf(entries[0]!) !== key || !isDeepStrictEqual(entries[0], cookie)) return false;
          await saved.cookies.remove(url, cookie.name);
        }
        return true;
      }));
      if (restored.some(result => result.status === "rejected" || result.value !== true)) {
        throw new Error("Windows could not restore the previous website session. Verify the account in the live Browser.");
      }
      throw failure;
    });
    cookieCommits.set(saved, next);
    return next.finally(() => { if (cookieCommits.get(saved) === next) cookieCommits.delete(saved); });
  };
}

export class SecretBridge {
  readonly name = "oxSecret" + randomUUID().replaceAll("-", "");
  readonly callback = "__" + this.name + "Result";
  private readonly started = new Set<number>();
  private readonly active = new Set<number>();

  constructor(private readonly document: SecretDocument, private readonly signal: AbortSignal,
    private readonly current: () => boolean, private readonly retrieve: (input: unknown) => Promise<SecretValue>) {
    if (new URL(document.origin).protocol !== "https:") throw new Error("Protected input requires an HTTPS document.");
  }

  runtime() {
    return `(() => {
      const binding = globalThis[${JSON.stringify(this.name)}];
      if (typeof binding !== 'function') throw new Error('Secret retrieval is unavailable.');
      const documentID = ${JSON.stringify(this.document.documentID)};
      const requests = new Map();
      let next = 0;
      Object.defineProperty(globalThis, '__oxDocumentID', { value: documentID });
      Object.defineProperty(globalThis, ${JSON.stringify(this.callback)}, { value: reply => {
        const waiting = requests.get(reply.id);
        if (!waiting) return;
        requests.delete(reply.id);
        if (reply.error) waiting.reject(new Error(reply.error));
        else waiting.resolve(reply.value);
      } });
      const postMessage = input => {
        if (!input || input.documentID !== documentID) return Promise.reject(new Error('The protected document changed.'));
        const id = ++next;
        return new Promise((resolve, reject) => {
          requests.set(id,{resolve,reject});
          try { binding(JSON.stringify({ id, documentID, ref: input.ref })); }
          catch { requests.delete(id); reject(new Error('The protected request could not be sent.')); }
        });
      };
      Object.defineProperty(globalThis, 'webkit', { value: Object.freeze({ messageHandlers: Object.freeze({
        oxSecret: Object.freeze({ postMessage })
      }) }) });
    })()`;
  }

  async receive(sender: SecretDocument, payload: string): Promise<SecretReply | undefined> {
    if (!this.valid(sender) || payload.length > 4096) return;
    let input: { id?: unknown; documentID?: unknown; ref?: unknown };
    try { input = JSON.parse(payload); }
    catch { return; }
    const id = input?.id;
    if (typeof id !== "number" || !Number.isSafeInteger(id) || id < 1 || input.documentID !== this.document.documentID || this.started.has(id)) return;
    if (this.active.size >= 6 || this.started.size >= 128) return { id, error: "This action reached the protected request limit." };
    this.started.add(id);
    this.active.add(id);
    try {
      const value = await this.retrieve(input.ref);
      if (this.valid(sender)) return { id, value };
    } catch {
      if (this.valid(sender)) return { id, error: "The protected value was unavailable to this action." };
    } finally { this.active.delete(id); }
  }

  reply(reply: SecretReply) {
    this.signal.throwIfAborted();
    if (!this.current()) throw new Error("The protected document changed.");
    return `globalThis[${JSON.stringify(this.callback)}](${JSON.stringify(reply)})`;
  }

  private valid(sender: SecretDocument) {
    const expected = this.document;
    return !this.signal.aborted && this.current() && sender.documentID === expected.documentID && sender.origin === expected.origin &&
      sender.contextID === expected.contextID && sender.sessionID === expected.sessionID;
  }
}

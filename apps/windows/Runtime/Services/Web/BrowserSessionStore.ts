import { BrowserSession, SiteTrust } from "./BrowserSession";
import type { WebBrowser } from "./ServiceWebKit";
import { browserURL } from "./BrowserNavigation";
import type { SaveDownload } from "./BrowserDownloads";
import type { NetworkContent } from "./BrowserEventLog";
import { isWebConversationPage } from "./WebConversationSupport";

export class BrowserSessionStore {
  private sessions = new Map<string, BrowserSession>();
  private readonly userHosts = new Map<string, string>();
  private readonly siteTrust = new Map<string, SiteTrust>();
  static readonly maximumAgentPages = 8;

  constructor(private browser: () => WebBrowser, private saveDownload: SaveDownload) {}

  private livePages() {
    for (const [id, page] of this.sessions) if (!page.isOpen) this.sessions.delete(id);
    return [...this.sessions.values()].sort((a, b) => a.lastActiveAt - b.lastActiveAt || a.id.localeCompare(b.id));
  }

  private agentPages() { return this.livePages().filter(page => !isWebConversationPage(page.owner)); }

  async open(owner: string, url: string, signal: AbortSignal, networkContent?: NetworkContent) {
    signal.throwIfAborted();
    const typed = this.userHosts.get(owner);
    const address = browserURL(url, typed);
    const userHost = address.hostname === typed ? typed : undefined;
    const pages = isWebConversationPage(owner) ? [] : this.agentPages();
    if (pages.length >= BrowserSessionStore.maximumAgentPages) {
      const idle = pages.find(page => page.isIdle);
      if (!idle) throw new Error("The active Profile already has eight agent pages in use.");
      this.destroy(idle);
    }
    const browser = this.browser();
    const { window } = browser;
    try {
      const trust = this.siteTrust.get(owner) ?? new SiteTrust();
      this.siteTrust.set(owner, trust);
      const page = new BrowserSession(owner, browser, networkContent, this.saveDownload, userHost, trust);
      this.sessions.set(page.id, page);
      window.once("closed", () => this.sessions.delete(page.id));
      return await page.open(address.href, signal);
    } catch (error) {
      if (!window.isDestroyed()) window.destroy();
      throw error;
    }
  }

  async browsing<T>(owner: string, host: string, operation: () => Promise<T>) {
    this.userHosts.set(owner, host);
    try { return await operation(); }
    finally { this.userHosts.delete(owner); }
  }

  list(owner: string) {
    return { pages: this.agentPages().map(page => page.describe(owner)), limit: BrowserSessionStore.maximumAgentPages };
  }

  requirePage(owner: string, id: string) {
    const page = this.sessions.get(id);
    if (!page?.isOpen || page.owner !== owner) throw new Error("The selected page is closed or unavailable.");
    return page;
  }

  pageOf(owner: string, domain: string) {
    return this.livePages().findLast(page => page.owner === owner && page.isIdle && (page.host === domain || page.host.endsWith("." + domain)));
  }

  requireFramePage(owner: string, id: string) {
    const page = this.livePages().find(item => item.owner === owner && item.knowsFrame(id));
    if (!page) throw new Error("The selected frame is unavailable. List the page’s frames and select a fresh frameId.");
    return page;
  }

  close(owner: string, id: string) {
    const page = this.requirePage(owner, id);
    if (!page.isIdle) throw new Error("The selected page is busy.");
    this.destroy(page);
    return { closed: true };
  }

  closeScope(owner?: string) {
    if (owner === undefined) this.siteTrust.clear();
    else this.siteTrust.delete(owner);
    for (const page of this.livePages()) if (owner === undefined || page.owner === owner) this.destroy(page);
  }

  closeSite(site: string) {
    for (const page of this.livePages()) if (page.host === site || page.host.endsWith("." + site)) this.destroy(page);
  }

  private destroy(page: BrowserSession) {
    this.sessions.delete(page.id);
    page.destroy();
  }
}

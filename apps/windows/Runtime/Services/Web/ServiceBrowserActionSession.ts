import { randomUUID } from "node:crypto";
import { BrowserWindow, session, type Session } from "electron";
import { redactSecrets } from "../../Credentials/SecretAttempt";
import { BrowserSession } from "./BrowserSession";
import { copyProtectedSiteCookies } from "./SecretBridge";
import { allowsProtectedDocument, protectSecretPartition } from "./SecretRequestGuard";

export async function privateWebsiteSignIn(owner: string, address: URL, domain: string, saved: Session, expression: string,
  retrieve: (reference: unknown, active: AbortSignal) => Promise<string | Record<string, string>>,
  authorize: (active: AbortSignal, prompt: boolean) => Promise<void>, check: () => void, signal: AbortSignal) {
  signal.throwIfAborted();
  const active = AbortSignal.any([signal, AbortSignal.timeout(45_000)]);
  const partition = session.fromPartition("ox-private-login-" + randomUUID(), { cache: false });
  const stopProxy = await protectSecretPartition(partition, domain, active);
  let window: BrowserWindow | undefined;
  try {
    if (!allowsProtectedDocument(partition, address.origin)) throw new Error("The selected website is outside the credential’s approved domain.");
    const saveCookies = await copyProtectedSiteCookies(saved, partition, domain, active);
    active.throwIfAborted();
    window = new BrowserWindow({ show: false, webPreferences: { session: partition, sandbox: true, contextIsolation: true,
      nodeIntegration: false, webSecurity: true, disableDialogs: true, devTools: false, navigateOnDragDrop: false } });
    const page = new BrowserSession(owner, { window, contents: window.webContents });
    const { mainFrameId } = await page.open(address.href, active);
    const values: string[] = [];
    const action = await page.prepareProtectedLogin(mainFrameId, address, expression, active, async (reference, operation) => {
      const result = await retrieve(reference, operation);
      operation.throwIfAborted();
      values.push(...(typeof result === "string" ? [result] : Object.values(result)));
      return result;
    });
    const loaded = await page.finishProtectedLogin(action.status === "navigated", active);
    if (!allowsProtectedDocument(partition, new URL(loaded.url).origin)) throw new Error("Private sign-in left the approved website.");
    if (!values.length) throw new Error("This page did not use the saved account. Continue sign-in in the live Browser.");
    await saveCookies(cookie => {
      const fields = [cookie.name, cookie.value, cookie.domain, cookie.path];
      return cookie.secure === true && cookie.httpOnly === true && JSON.stringify(redactSecrets(fields, values)) === JSON.stringify(fields);
    }, prompt => authorize(active, prompt), check);
    return { interaction: "automatic" as const, authentication: "unverified" as const };
  } finally {
    if (window && !window.isDestroyed()) window.destroy();
    stopProxy();
    await partition.clearStorageData().catch(() => {});
  }
}

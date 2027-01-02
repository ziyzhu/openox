import type { WebContents } from "electron";
import { Log } from "../../../Diagnostics/Logging";

type Value = { text: string; host: string };
export type LoginCredential = { host: string; username: string; password: string };
export const loginCaptureChannel = "ox:login-capture";

const sameSite = (a: string, b: string) => a === b || a.endsWith("." + b) || b.endsWith("." + a);
const bounded = (value: unknown): value is string => typeof value === "string" && value.length > 0 && value.length <= 1024;

export class LoginCapture {
  private username?: Value;
  private email?: Value;
  private password?: Value;

  constructor(private readonly contents: WebContents) {
    contents.ipc.on(loginCaptureChannel, this.receive);
    this.control(true);
    Log.service.info("LoginCapture.install");
  }

  private control(active: boolean) {
    if (this.contents.isDestroyed()) return;
    for (const frame of this.contents.mainFrame.framesInSubtree) frame.send(loginCaptureChannel, active);
  }

  private readonly receive = ({ senderFrame }: Electron.IpcMainEvent, body: unknown) => {
    const origin = senderFrame && URL.parse(senderFrame.origin);
    if (!origin || origin.protocol !== "https:" || !body || typeof body !== "object") return;
    const { kind, value, username } = body as Record<string, unknown>;
    if (kind === "ready") { senderFrame.send(loginCaptureChannel, true); return; }
    if (!bounded(value)) return;
    const captured = { text: value, host: origin.hostname };
    if (kind === "username") this.username = captured;
    else if (kind === "email") this.email = captured;
    else if (kind === "password") {
      if (username !== undefined) {
        if (senderFrame !== this.contents.mainFrame || !bounded(username)) return;
        this.username = { text: username, host: captured.host };
      }
      this.password = captured;
    }
  };

  credential(): LoginCredential | undefined {
    const password = this.password;
    const name = [this.username, this.email].find(value => value && password && sameSite(value.host, password.host));
    return password && name ? { host: password.host, username: name.text, password: password.text } : undefined;
  }

  discard() {
    this.control(false);
    if (!this.contents.isDestroyed()) this.contents.ipc.removeListener(loginCaptureChannel, this.receive);
    this.username = this.email = this.password = undefined;
  }
}

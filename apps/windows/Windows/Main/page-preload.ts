import { ipcRenderer } from "electron";

const channel = "ox:login-capture";
const events = ["input", "change", "blur"];
let active = false;

function kind(element: EventTarget | null | undefined) {
  if (!(element instanceof HTMLInputElement)) return;
  const tokens = (element.getAttribute("autocomplete") ?? "").toLowerCase().split(/\s+/);
  return tokens.includes("current-password") ? "password" : tokens.includes("username") ? "username" : tokens.includes("email") ? "email" : undefined;
}

function post(element: EventTarget | null | undefined) {
  const type = kind(element);
  const { value } = (element ?? {}) as HTMLInputElement;
  if (type && value) ipcRenderer.send(channel, { kind: type, value });
}

const changed = (event: Event) => post(event.composedPath()[0] ?? event.target);
const leaving = () => document.querySelectorAll("input[autocomplete]").forEach(post);

function submitted(event: SubmitEvent) {
  const form = event.target;
  if (!event.isTrusted || window !== window.top || !(form instanceof HTMLFormElement)) return;
  const { submitter } = event;
  const label = (submitter instanceof HTMLInputElement ? submitter.value : submitter?.textContent ?? "").trim().toLowerCase().replace(/\s+/g, " ");
  if (!["sign in", "log in", "login"].includes(label)) return;
  const inputs = [...form.elements].filter(element => element instanceof HTMLInputElement);
  const passwords = inputs.filter(element => element.type === "password");
  const usernames = inputs.filter(element => ["username", "email"].includes(kind(element) ?? ""));
  if (passwords.length !== 1 || usernames.length !== 1) return;
  const [password, username] = [passwords[0]!, usernames[0]!];
  if (password.hasAttribute("autocomplete") || [username, password].some(element => element.matches(":disabled") || !element.getClientRects().length || !element.value)) return;
  ipcRenderer.send(channel, { kind: "password", value: password.value, username: username.value });
}

ipcRenderer.on(channel, (_event, wanted: boolean) => {
  if (wanted === active) return;
  active = wanted;
  const change = wanted ? "addEventListener" as const : "removeEventListener" as const;
  for (const type of events) document[change](type, changed, true);
  document[change]("submit", submitted as EventListener, true);
  window[change]("pagehide", leaving, true);
});
ipcRenderer.send(channel, { kind: "ready" });

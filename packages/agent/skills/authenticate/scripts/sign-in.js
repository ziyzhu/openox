const maxSteps = 6;
const settleMilliseconds = 800;
const purpose = String(args?.purpose || "Sign in");
const notes = [];

const hostOf = url => (/^https?:\/\/([^/?#:]+)/i.exec(url ?? "")?.[1] ?? "").toLowerCase();
const owns = (domain, host) => host === domain || host.endsWith("." + domain);
const site = host => host.split(".").slice(-2).join(".");
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const describe = error => ({ code: error?.code ?? null, message: String(error?.message ?? error) });

async function describeService(domain) {
  const inspected = await ox.service.inspect({ purpose, domain });
  const standard = inspected.standardActions ?? [];
  return {
    domain: inspected.service.domain,
    id: "web:" + inspected.service.domain,
    kind: inspected.service.kind,
    signInUrl: inspected.service.signInUrl ?? `https://${inspected.service.domain}/`,
    signIn: standard.includes("listSessions") && standard.includes("login"),
    auth: inspected.auth ?? [],
    accounts: (inspected.secrets ?? []).filter(secret => secret.type === "account"),
  };
}

function identities(service) {
  const names = new Map();
  for (const account of service.accounts) {
    const name = account.displayName.toLowerCase();
    names.set(name, [...(names.get(name) ?? []), account]);
  }
  return [...names.values()].map(candidates => candidates.find(account => account.serviceID === service.id) ?? candidates[0]);
}

function savedAccount(service, requested) {
  if (requested) {
    if (!service.accounts.some(account => account.key === requested)) {
      throw Object.assign(new Error(`Saved account ${requested} is not available to ${service.domain}.`), { code: "invalid_argument" });
    }
    return requested;
  }
  const saved = identities(service);
  return saved.length === 1 ? saved[0].key : null;
}

function passwordMethod(service) {
  return service.auth.find(method => method.type === "password") ?? service.auth[0] ?? null;
}

async function loginRoute(service, requested) {
  const account = savedAccount(service, requested);
  if (account) return { service, auth: passwordMethod(service), account };
  for (const method of service.auth.filter(method => method.type === "provider")) {
    try {
      const provider = await describeService(method.service.replace(/^web:/, ""));
      const providerAccount = provider.signIn ? savedAccount(provider, null) : null;
      if (providerAccount) return { service: provider, auth: method, account: providerAccount };
    } catch (error) {
      notes.push({ step: "provider", service: method.service, ...describe(error) });
    }
  }
  return null;
}

async function frames(pageId) {
  return (await ox.web.browser.frames({ purpose, pageId })).frames;
}

function serviceFrame(list, domain) {
  const main = list.find(frame => frame.isMainFrame);
  if (main && owns(domain, hostOf(main.origin))) return main;
  return list.find(frame => owns(domain, hostOf(frame.origin))) ?? null;
}

async function sessions(service, pageId) {
  const frame = serviceFrame(await frames(pageId), service.domain);
  if (!frame) return null;
  try {
    const result = await ox.service.invoke({ purpose, name: `${service.id}:listSessions`, frameId: frame.id, input: {} });
    return Array.isArray(result) ? result : null;
  } catch (error) {
    if (error?.code === "permission_denied") throw error;
    notes.push({ step: "listSessions", service: service.domain, ...describe(error) });
    return null;
  }
}

function sorted(value) {
  if (Array.isArray(value)) return value.map(sorted);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(Object.keys(value).sort().map(key => [key, sorted(value[key])]));
}

function screen(result, frame) {
  return JSON.stringify([frame.origin, sorted(result?.page?.document ?? null)]);
}

async function nextStep(service, route, pageId) {
  const list = await frames(pageId);
  const main = list.find(frame => frame.isMainFrame);
  const host = hostOf(main?.origin ?? "");
  if (!owns(service.domain, host) && main?.serviceID && main.serviceID !== service.id) {
    const other = main.serviceID === route.service.id ? route.service : await describeService(main.serviceID.replace(/^web:/, ""));
    if (other.signIn && (other.id === route.service.id || site(host) === site(service.domain))) {
      const auth = other.id === route.service.id && route.service !== service ? null : passwordMethod(other);
      return { target: other, frame: main, input: { account: { $secret: route.account }, ...(auth ? { auth } : {}) } };
    }
  }
  const frame = serviceFrame(list, service.domain);
  if (!frame) return null;
  if (route.service === service) {
    return { target: service, frame, input: { account: { $secret: route.account }, ...(route.auth ? { auth: route.auth } : {}) } };
  }
  return { target: service, frame, input: { auth: route.auth } };
}

async function login(target, frame, input) {
  return await ox.service.invoke({ purpose, name: `${target.id}:login`, frameId: frame.id, input });
}

function outcome(status, reason, pageId, found, steps) {
  return { status, reason, pageId, sessions: found ?? [], steps, notes };
}

const service = await describeService(String(args?.domain ?? ""));
if (service.kind !== "web") {
  throw Object.assign(new Error(`${service.domain} is not a website; use its standard setup action.`), { code: "invalid_argument" });
}
if (!service.signIn) {
  throw Object.assign(new Error(`${service.domain} has no listSessions and login actions.`), { code: "unsupported" });
}

const pageId = args?.pageId ?? (await ox.web.browser.newPage({ purpose, url: args?.url ?? service.signInUrl })).pageId;
const existing = await sessions(service, pageId);
if (existing?.length) return outcome("signedIn", "alreadySignedIn", pageId, existing, 0);

const handoff = args?.handoff === true;
const saved = identities(service);
if (!handoff && !args?.account && saved.length > 1) {
  return { ...outcome("needsChoice", "severalSavedLogins", pageId, [], 0), accounts: saved.map(({ key, displayName }) => ({ key, displayName })) };
}

const route = handoff ? null : await loginRoute(service, args?.account ?? null);
let steps = 0;
let lastScreen = null;
let observed = null;
let blocked = "stepLimit";
while (route && steps < maxSteps) {
  const step = await nextStep(service, route, pageId);
  if (!step) {
    blocked = "uncoveredPage";
    break;
  }
  let result;
  try {
    result = await login(step.target, step.frame, step.input);
  } catch (error) {
    if (error?.code === "permission_denied") throw error;
    notes.push({ step: "login", service: step.target.domain, index: steps, ...describe(error) });
    blocked = "loginFailed";
    break;
  }
  steps += 1;
  await sleep(settleMilliseconds);
  const found = await sessions(service, pageId);
  if (found?.length) return outcome("signedIn", "automatic", pageId, found, steps);
  observed = result?.page?.document ?? null;
  const current = screen(result, step.frame);
  if (current === lastScreen) {
    blocked = "screenUnchanged";
    break;
  }
  lastScreen = current;
}
if (route) {
  const main = (await frames(pageId)).find(frame => frame.isMainFrame);
  return { ...outcome("blocked", blocked, pageId, [], steps), origin: main?.origin ?? null, screen: observed };
}

const password = service.auth.find(method => method.type === "password");
if (!handoff && password) {
  const frame = serviceFrame(await frames(pageId), service.domain);
  if (frame) {
    try {
      await login(service, frame, { auth: password });
    } catch (error) {
      if (error?.code === "permission_denied") throw error;
      notes.push({ step: "prepare", service: service.domain, ...describe(error) });
    }
  }
}

const presented = await ox.web.browser.showPage({ purpose, pageId, signIn: service.domain });
if (presented.status !== "completed") return outcome("cancelled", "cancelled", pageId, [], steps);
await sleep(settleMilliseconds);
const found = await sessions(service, pageId);
if (!found?.length) return outcome("unverified", "stillSignedOut", pageId, [], steps);
return outcome("signedIn", "manual", pageId, found, steps);

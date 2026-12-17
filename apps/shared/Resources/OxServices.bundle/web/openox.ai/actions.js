function createEmbeddedAutomation({ timeout = 5000 } = {}) {
  const normalize = value => String(value ?? "").replace(/\s+/g, " ").trim();
  const matches = (actual, expected, exact = false) => exact
    ? normalize(actual) === normalize(expected)
    : normalize(actual).toLowerCase().includes(normalize(expected).toLowerCase());
  const visible = element => {
    if (!element.isConnected || element.closest('[hidden], [inert], [aria-hidden="true"]')) return false;
    for (let node = element; node?.nodeType === 1; node = node.parentElement) {
      const style = getComputedStyle(node);
      if (style.display === "none" || style.visibility === "hidden" || style.visibility === "collapse") return false;
    }
    return element.getClientRects().length > 0;
  };
  const disabled = element => element.matches(":disabled") || !!element.closest('[aria-disabled="true"], [inert]');
  const label = element => {
    const ids = element.getAttribute("aria-labelledby");
    if (ids) {
      const text = normalize(ids.split(/\s+/).map(id => element.ownerDocument.getElementById(id)?.textContent ?? "").join(" "));
      if (text) return text;
    }
    if (element.hasAttribute("aria-label")) return normalize(element.getAttribute("aria-label"));
    if (element.labels?.length) return normalize(Array.from(element.labels, item => item.textContent).join(" "));
    if (element.tagName === "IMG") return normalize(element.getAttribute("alt"));
    if (element.tagName === "INPUT" && ["submit", "reset", "button"].includes(element.type)) return normalize(element.value);
    return normalize(element.getAttribute("title") || (["INPUT", "TEXTAREA", "SELECT"].includes(element.tagName) ? "" : element.textContent));
  };
  const role = element => {
    const explicit = element.getAttribute("role")?.trim().split(/\s+/)[0];
    if (explicit) return explicit;
    const tag = element.tagName;
    if (tag === "INPUT") {
      const type = element.type;
      if (["button", "submit", "reset", "image"].includes(type)) return "button";
      if (["checkbox", "radio"].includes(type)) return type;
      if (type === "range") return "slider";
      if (type === "number") return "spinbutton";
      if (type === "search") return "searchbox";
      if (["text", "email", "tel", "url"].includes(type)) return "textbox";
      return "";
    }
    if (tag === "A") return element.hasAttribute("href") ? "link" : "";
    if (tag === "SELECT") return element.multiple || element.size > 1 ? "listbox" : "combobox";
    if (/^H[1-6]$/.test(tag)) return "heading";
    return ({ BUTTON: "button", TEXTAREA: "textbox", OPTION: "option", IMG: "img", UL: "list", OL: "list", LI: "listitem", TABLE: "table", TR: "row", TD: "cell", TH: "columnheader", DIALOG: "dialog", MAIN: "main", NAV: "navigation" })[tag] ?? "";
  };
  const duration = value => {
    const ms = value ?? timeout;
    if (!Number.isFinite(ms) || ms < 0 || ms > 30000) throw new Error("Automation timeout must be between 0 and 30000 ms");
    return ms;
  };
  duration(timeout);
  const pause = () => new Promise(resolve => setTimeout(resolve, 25));
  const locator = (resolve, description) => {
    const unique = () => {
      const elements = resolve();
      if (elements.length > 1) throw new Error(`Strict locator matched ${elements.length} elements: ${description}`);
      return elements[0];
    };
    const wait = async (predicate, options = {}) => {
      const deadline = Date.now() + duration(options.timeout);
      for (;;) {
        const element = unique();
        if (predicate(element)) return element;
        if (Date.now() >= deadline) throw new Error(`Locator condition timed out: ${description}`);
        await pause();
      }
    };
    const actionable = options => wait(element => element && visible(element) && !disabled(element), options);
    const clickElement = element => {
      element.scrollIntoView({ block: "center", inline: "center" });
      const rect = element.getBoundingClientRect();
      const hit = element.ownerDocument.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
      if (!hit || hit !== element && !element.contains(hit)) throw new Error(`Locator is obscured: ${description}`);
      if (!element.isConnected || disabled(element)) throw new Error(`Locator became unavailable: ${description}`);
      element.click();
    };
    const api = {
      ...queries(() => resolve()),
      filter({ hasText }) {
        if (typeof hasText !== "string") throw new Error("filter requires a string hasText");
        return locator(() => resolve().filter(element => matches(element.textContent, hasText)), `${description}.filter`);
      },
      nth(index) {
        if (!Number.isSafeInteger(index) || index < 0) throw new Error("nth requires a nonnegative integer");
        return locator(() => resolve().slice(index, index + 1), `${description}.nth(${index})`);
      },
      first() { return api.nth(0); },
      last() { return locator(() => resolve().slice(-1), `${description}.last()`); },
      async count() { return resolve().length; },
      async isVisible() { const element = unique(); return !!element && visible(element); },
      async waitFor({ state = "visible", ...options } = {}) {
        if (!["attached", "detached", "visible", "hidden"].includes(state)) throw new Error("Unsupported locator state");
        await wait(element => state === "attached" ? !!element : state === "detached" ? !element : state === "visible" ? !!element && visible(element) : !element || !visible(element), options);
      },
      async innerText(options) { return (await wait(element => !!element, options)).innerText; },
      async textContent(options) { return (await wait(element => !!element, options)).textContent; },
      async getAttribute(name, options) { return (await wait(element => !!element, options)).getAttribute(name); },
      async allTextContents() { return resolve().map(element => element.textContent ?? ""); },
      async click(options) { clickElement(await actionable(options)); },
      async fill(value, options) {
        if (typeof value !== "string") throw new Error("fill requires a string");
        const element = await actionable(options);
        if (element.readOnly) throw new Error(`Locator is read-only: ${description}`);
        if (element.tagName === "INPUT" && !["text", "email", "password", "search", "tel", "url", "number"].includes(element.type)) throw new Error("Unsupported input type for fill");
        const view = element.ownerDocument.defaultView;
        const prototype = element.tagName === "INPUT" ? view.HTMLInputElement.prototype : element.tagName === "TEXTAREA" ? view.HTMLTextAreaElement.prototype : null;
        element.focus();
        if (prototype) Object.getOwnPropertyDescriptor(prototype, "value").set.call(element, value);
        else if (element.isContentEditable) element.textContent = value;
        else throw new Error("fill requires an input, textarea, or contenteditable element");
        element.dispatchEvent(new view.Event("input", { bubbles: true }));
        element.dispatchEvent(new view.Event("change", { bubbles: true }));
      },
      async check(options) { await api.setChecked(true, options); },
      async uncheck(options) { await api.setChecked(false, options); },
      async setChecked(checked, options) {
        if (typeof checked !== "boolean") throw new Error("setChecked requires a boolean");
        const element = await actionable(options);
        if (element.tagName !== "INPUT" || !["checkbox", "radio"].includes(element.type)) throw new Error("setChecked requires a checkbox or radio input");
        if (element.checked === checked) return;
        clickElement(element);
        if (element.checked !== checked) throw new Error("Checked state unverified after dispatch; inspect before retrying");
      },
      async selectOption(value, options) {
        const values = Array.isArray(value) ? value : [value];
        if (values.some(item => typeof item !== "string")) throw new Error("selectOption accepts string values only");
        const element = await actionable(options);
        if (element.tagName !== "SELECT" || !element.multiple && values.length !== 1) throw new Error("Invalid selectOption target or values");
        const selected = Array.from(element.options).filter(option => values.includes(option.value));
        if (values.some(value => !selected.some(option => option.value === value)) || selected.some(option => option.disabled || option.parentElement?.disabled)) throw new Error("Select option is missing or disabled");
        for (const option of element.options) option.selected = values.includes(option.value);
        const view = element.ownerDocument.defaultView;
        element.dispatchEvent(new view.Event("input", { bubbles: true }));
        element.dispatchEvent(new view.Event("change", { bubbles: true }));
        return selected.map(option => option.value);
      },
    };
    return api;
  };
  function queries(roots) {
    const find = predicate => [...new Set(roots().flatMap(root => Array.from(root.querySelectorAll("*"))))].filter(predicate);
    return {
      locator(selector) { return locator(() => [...new Set(roots().flatMap(root => Array.from(root.querySelectorAll(selector))))], "css locator"); },
      getByRole(expected, { name, exact = false, includeHidden = false } = {}) {
        return locator(() => find(element => role(element) === expected && (includeHidden || visible(element)) && (name === undefined || matches(label(element), name, exact))), `role=${expected}`);
      },
      getByLabel(text, { exact = false } = {}) {
        return locator(() => find(element => element.matches("input, textarea, select, button, [contenteditable], [aria-label], [aria-labelledby]") && matches(label(element), text, exact)), "label locator");
      },
      getByText(text, { exact = false } = {}) {
        return locator(() => find(element => !element.matches("script, style, head, title") && matches(element.textContent, text, exact)
          && !Array.from(element.children).some(child => matches(child.textContent, text, exact))), "text locator");
      },
      getByPlaceholder(text, { exact = false } = {}) {
        return locator(() => find(element => element.hasAttribute("placeholder") && matches(element.getAttribute("placeholder"), text, exact)), "placeholder locator");
      },
      getByTestId(value) { return locator(() => find(element => element.getAttribute("data-testid") === value), "test id locator"); },
    };
  }
  return queries(() => [document]);
}

window.ox.install(({ action }) => {
  async function read(path) {
    const response = await fetch(path, { credentials: "include", cache: "no-store" });
    const data = await response.json().catch(() => { throw new Error("Farm returned invalid JSON"); });
    if (!response.ok) throw new Error(data.error || "Farm request failed (HTTP " + response.status + ")");
    return data;
  }
  const validOrigin = origin => typeof origin === "string" && /^[\w.-]+(?:\/[\w.-]+)+$/.test(origin) && !origin.includes("..");
  action("searchRepositories", { async invoke(args) {
    const query = String(args.query ?? "").trim();
    const page = args.cursor === undefined ? 1 : Number(args.cursor);
    if (!Number.isSafeInteger(page) || page < 1) throw new Error("Invalid page cursor");
    const params = new URLSearchParams({ ...(query ? { q: query } : {}), page: String(page) });
    const result = await read("/farm/api/repositories?" + params);
    if (!Array.isArray(result.repositories) || !Number.isInteger(result.page) || !Number.isInteger(result.pages)) throw new Error("Unexpected Farm list response");
    return { items: result.repositories.map(r => ({
      name: r.name, origin: r.origin, listedCommit: r.commit,
      author: r.bundled ? "Ox" : (r.maintainers || []).map(m => m.login).join(", "),
      ownershipVerified: r.ownership === "verified", serviceCount: r.services.length, skillCount: r.skills.length,
    })), nextCursor: result.page < result.pages ? String(result.page + 1) : null, total: result.total };
  }});
  action("getRepository", { async invoke(args) {
    const origin = args.origin;
    if (!validOrigin(origin)) throw new Error("Invalid repository origin");
    const summary = await read("/farm/api/repositories/" + origin);
    if (summary.origin !== origin || !/^[a-f0-9]{40}$/.test(summary.commit)) throw new Error("Unexpected Farm repository summary");
    const repository = await read("/farm/api/repositories/" + origin + "@" + summary.commit);
    if (repository.origin !== origin || repository.commit !== summary.commit || !Array.isArray(repository.services) || !Array.isArray(repository.skills)) throw new Error("Unexpected Farm repository detail");
    const limit = args.limit ?? 10;
    if (!Number.isInteger(limit) || limit < 1 || limit > 20) throw new Error("Invalid limit");
    let offset = 0;
    if (args.cursor !== undefined) {
      const match = /^([a-f0-9]{40}):(0|[1-9]\d*)$/.exec(args.cursor);
      if (!match || match[1] !== repository.commit) throw new Error("Stale or invalid repository cursor");
      offset = Number(match[2]);
    }
    const serviceCount = repository.services.length, skillCount = repository.skills.length, total = serviceCount + skillCount;
    if (!Number.isSafeInteger(offset) || offset > total) throw new Error("Invalid repository cursor offset");
    const end = Math.min(offset + limit, total);
    const services = repository.services.slice(offset, Math.min(end, serviceCount)).map(s => ({
      id: s.id, name: s.name, actions: (s.actions || []).map(a => ({ id: a.id, description: a.description || "", asksApproval: a.requireApproval === true }))
    }));
    const skills = repository.skills.slice(Math.max(0, offset - serviceCount), Math.max(0, end - serviceCount)).map(s => ({ name: s.name, description: s.description || "" }));
    return { name: repository.name, origin, listedCommit: repository.commit,
      connect: repository.bundled ? null : { origin: repository.installUrl, commit: repository.commit },
      serviceCount, skillCount, services, skills, nextCursor: end < total ? repository.commit + ":" + end : null };
  }});
  action("listSessions", { async invoke() {
    const session = await read("/farm/api/session");
    if (session.identity === undefined) return [];
    if (typeof session.identity !== "string" || typeof session.login !== "string" || !session.login) throw new Error("Invalid Farm session evidence");
    return [{ id: session.identity, label: session.login, url: "https://openox.ai/farm/add" }];
  }});
  action("login", { async invoke() {
    const session = await read("/farm/api/session");
    if (session.identity !== undefined && session.repositoryAccess === "private") return null;
    const provider = (session.identityProviders || []).find(candidate => candidate.id === "github");
    if (!provider) throw new Error("GitHub sign-in is not available on Ox Farm");
    location.assign("/farm/api/auth/github/start?return=add&access=private");
    return null;
  }});
  action("discoverRepositories", { async invoke() {
    const result = await read("/farm/api/repositories/discover");
    if (!["public", "private"].includes(result.repositoryAccess) || !Array.isArray(result.repositories)) throw new Error("Unexpected Farm discovery response");
    return { repositoryAccess: result.repositoryAccess, items: result.repositories.map(r => ({
      name: r.name, origin: r.origin, visibility: r.visibility, commit: r.commit, version: r.version, valid: r.valid,
      ...(r.error ? { error: r.error } : {}), listing: r.listing === "listed" ? "listed" : "unlisted", serviceCount: r.serviceCount, skillCount: r.skillCount,
      connect: r.valid ? { origin: r.installUrl, commit: r.commit } : null,
    })) };
  }});
});
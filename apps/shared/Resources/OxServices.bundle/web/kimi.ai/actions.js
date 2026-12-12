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
    const sleep = ms => new Promise(r => setTimeout(r, ms));
    const text = () => (document.body.innerText || "").replace(/\s+/g, " ");
    const wait = async (fn, ms, msg) => { const end = Date.now() + ms; while (Date.now() < end) { const v = fn(); if (v) return v; await sleep(200); } throw new Error(msg); };
    const btn = label => [...document.querySelectorAll("button")].filter(b => b.textContent.trim() === label);
    const onSettings = () => location.pathname.startsWith("/settings") && /Account & Security/.test(text());
    const signedIn = () => !!document.querySelector('a[href="/settings"]') || onSettings();
    const signedOut = () => !signedIn() && /\bLog in\b/.test(text().slice(0, 4000));
    action("listSessions", { async invoke() {
        await wait(() => signedIn() || signedOut(), 15000, "Kimi page did not load");
        if (signedOut()) return [];
        const name = [...document.querySelectorAll('a[href="/membership/subscription"]')][0]?.parentElement?.innerText.split("\n").map(s => s.trim()).filter(Boolean).find(s => !/^(Plus|Pro|Free|Upgrade plan)$/i.test(s)) || "Kimi account";
        return [{ id: "kimi-ai:" + name.toLowerCase().replace(/\s+/g, "-"), label: name, url: "https://www.kimi.ai/" }];
    } });
    action("login", { async invoke() { const b = btn("Log in")[0]; if (b) b.click(); return null; } });
    const read = () => {
        const t = text();
        const renew = (t.match(/Next auto-renewal date:\s*(\d{4}-\d{2}-\d{2})/i) || [])[1] || null;
        const ends = (t.match(/(?:expires|ends|valid until|available until)[^\d]{0,20}(\d{4}-\d{2}-\d{2})/i) || [])[1] || null;
        if (ends && /Resubscribe/.test(t)) return { plan: (t.match(/Saved Prompts (Plus|Pro|Ultra|Max)\b/) || [])[1] || null, nextRenewal: ends, status: "canceled" };
        const plan = (t.match(/Saved Prompts (Plus|Pro|Ultra|Max|Free)\b/) || t.match(/\b(Plus|Pro|Ultra|Max)\b (?:Resubscribe )?Upgrade plan/) || [])[1] || null;
        const hasCancel = btn("Cancel plan").length === 1;
        const status = renew && hasCancel ? "active" : (ends || /canceled|cancelled|will not renew|Resume|Renew plan/i.test(t)) ? "canceled" : (plan === "Free" ? "free" : "unknown");
        return { plan, nextRenewal: renew || ends, status };
    };
    const ready = async () => {
        if (!location.pathname.startsWith("/settings/subscription")) throw new Error("Open https://www.kimi.ai/settings/subscription before invoking");
        await wait(() => { if (signedOut()) throw new Error("Kimi sign-in required"); return /auto-renewal|Cancel plan|Valid until|Resubscribe|canceled|cancelled|Resume|Free/i.test(text()); }, 15000, "Kimi subscription settings did not load");
    };
    action("getMembership", { async invoke() { await ready(); return read(); } });
    action("cancelMembership", { async invoke() {
        await ready();
        const before = read();
        if (before.status !== "active") throw new Error("Kimi plan is not active (" + before.status + "); nothing to cancel");
        let confirm = btn("Cancel anyway");
        if (confirm.length !== 1) {
            const open = btn("Cancel plan");
            if (open.length !== 1) throw new Error("Kimi Cancel plan control is missing or ambiguous; nothing submitted");
            open[0].click();
            confirm = await wait(() => { const c = btn("Cancel anyway"); return c.length === 1 ? c : null; }, 8000, "Kimi cancellation prompt did not open; nothing submitted");
        }
        console.log(JSON.stringify({ action: "cancelMembership", phase: "confirming" }));
        confirm[0].click();
        let after;
        try { after = await wait(() => { if (btn("Cancel anyway").length) return null; const r = read(); return r.status !== "active" ? r : null; }, 20000, "timeout"); }
        catch { throw new Error("Kimi cancellation was confirmed but the page did not show a new status; reload and check before retrying"); }
        return { plan: after.plan || before.plan, status: after.status, nextRenewal: after.nextRenewal };
    } });
});

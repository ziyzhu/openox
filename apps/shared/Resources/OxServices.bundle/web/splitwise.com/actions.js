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
  const API = "/api/v3.0/";
  const csrf = () => document.querySelector('meta[name="csrf-token"]')?.content || null;
  async function call(path, { method = "GET", query, body } = {}) {
    if (location.hostname !== "secure.splitwise.com") throw new Error("Run Splitwise actions on a secure.splitwise.com page.");
    const url = new URL(API + path, location.origin);
    for (const [k, v] of Object.entries(query || {})) if (v !== undefined && v !== null && v !== "") url.searchParams.set(k, String(v));
    const headers = { Accept: "application/json" };
    if (body) { headers["Content-Type"] = "application/json"; const t = csrf(); if (t) headers["X-CSRF-Token"] = t; }
    const res = await fetch(url, { method, credentials: "include", headers, body: body ? JSON.stringify(body) : undefined });
    let data = null; try { data = await res.json(); } catch {}
    if (res.status === 401) { const e = new Error("Splitwise: not signed in."); e.status = 401; throw e; }
    if (res.status === 404) throw new Error("Splitwise: resource not found.");
    if (!res.ok || !data) throw new Error("Splitwise API " + path.split("/")[0] + " failed: HTTP " + res.status + (data?.error ? " " + data.error : ""));
    return data;
  }
  const name = u => [u?.first_name, u?.last_name].filter(Boolean).join(" ").trim() || u?.email || ("User " + u?.id);
  const bal = list => (list || []).map(b => ({ currencyCode: String(b.currency_code), amount: String(b.amount) }));
  const group = g => ({
    id: g.id, name: String(g.name ?? ""), updatedAt: g.updated_at ?? null,
    members: (g.members || []).map(m => ({ id: m.id, name: name(m), balance: bal(m.balance) })),
    simplifiedDebts: (g.simplified_debts || g.original_debts || []).map(d => ({ from: d.from, to: d.to, amount: String(d.amount), currencyCode: String(d.currency_code) })),
  });
  const expense = e => ({
    id: e.id, groupId: e.group_id ?? null, friendshipId: e.friendship_id ?? null,
    description: String(e.description ?? ""), details: e.details ?? null, payment: !!e.payment,
    cost: String(e.cost), currencyCode: String(e.currency_code), date: String(e.date),
    createdAt: e.created_at ?? null, updatedAt: e.updated_at ?? null, deletedAt: e.deleted_at ?? null,
    category: e.category?.name ?? null, createdBy: e.created_by ? name(e.created_by) : null,
    users: (e.users || []).map(u => ({ userId: u.user_id ?? u.user?.id, name: name(u.user), paidShare: String(u.paid_share), owedShare: String(u.owed_share), netBalance: String(u.net_balance) })),
  });
  const errText = errs => { if (!errs) return ""; if (Array.isArray(errs)) return errs.join("; "); return Object.entries(errs).map(([k, v]) => (k === "base" ? "" : k + ": ") + [].concat(v).join(", ")).filter(Boolean).join("; "); };

  action("listSessions", { async invoke() {
    try { const { user } = await call("get_current_user"); if (!user?.id) throw new Error("Splitwise returned no user."); return [{ id: String(user.id), label: name(user) + (user.email ? " (" + user.email + ")" : ""), url: "https://secure.splitwise.com/" }]; }
    catch (e) { if (e.status === 401) return []; throw e; }
  }});

  action("login", { async invoke() {
    const end = Date.now() + 15000;
    while (Date.now() < end) {
      const id = document.querySelector("#credentials_identity"), pw = document.querySelector("#credentials_password"), go = document.querySelector("#login-submit-button");
      if (id && pw && go && id.getClientRects().length && !go.disabled) return null;
      await new Promise(r => setTimeout(r, 150));
    }
    throw new Error("Splitwise sign-in form did not become ready on " + location.pathname + ".");
  }});

  action("getCurrentUser", { async invoke() {
    const { user } = await call("get_current_user");
    return { id: user.id, name: name(user), email: user.email ?? null, defaultCurrency: user.default_currency ?? null };
  }});

  action("listGroups", { async invoke() {
    const { groups } = await call("get_groups");
    return { items: (groups || []).map(group), nextCursor: null };
  }});

  action("getGroup", { async invoke({ groupId }) {
    const { group: g } = await call("get_group/" + groupId);
    if (!g) throw new Error("Splitwise: group " + groupId + " not found.");
    return group(g);
  }});

  action("listFriends", { async invoke() {
    const { friends } = await call("get_friends");
    return { items: (friends || []).map(f => ({ id: f.id, name: name(f), email: f.email ?? null, balance: bal(f.balance), groups: (f.groups || []).map(g => ({ groupId: g.group_id, balance: bal(g.balance) })) })), nextCursor: null };
  }});

  action("listExpenses", { async invoke(args) {
    const limit = args.limit ?? 20;
    const offset = args.cursor ? Number(args.cursor) : 0;
    if (!Number.isSafeInteger(offset) || offset < 0) throw new Error("Invalid cursor.");
    const { expenses } = await call("get_expenses", { query: { group_id: args.groupId, friend_id: args.friendId, dated_after: args.datedAfter, dated_before: args.datedBefore, limit, offset } });
    const items = (expenses || []).map(expense);
    return { items, nextCursor: items.length === limit ? String(offset + limit) : null };
  }});

  action("getExpense", { async invoke({ expenseId }) {
    const { expense: e } = await call("get_expense/" + expenseId);
    if (!e) throw new Error("Splitwise: expense " + expenseId + " not found.");
    return expense(e);
  }});

  action("createExpense", { async invoke(args) {
    const body = { cost: args.cost, description: args.description, group_id: args.groupId ?? 0 };
    if (args.currencyCode) body.currency_code = args.currencyCode.toUpperCase();
    if (args.date) body.date = args.date;
    if (args.details) body.details = args.details;
    if (args.payment) body.payment = true;
    if (args.users?.length) {
      if (args.splitEqually) throw new Error("Use either splitEqually or users, not both.");
      const cents = s => Math.round(Number(s) * 100), total = cents(args.cost);
      if (args.users.reduce((a, u) => a + cents(u.paidShare), 0) !== total || args.users.reduce((a, u) => a + cents(u.owedShare), 0) !== total) throw new Error("Paid shares and owed shares must each sum to the cost.");
      args.users.forEach((u, i) => { body["users__" + i + "__user_id"] = u.userId; body["users__" + i + "__paid_share"] = u.paidShare; body["users__" + i + "__owed_share"] = u.owedShare; });
    } else {
      if (!args.splitEqually || !args.groupId) throw new Error("Provide users with shares, or splitEqually with a groupId.");
      body.split_equally = true;
    }
    const data = await call("create_expense", { method: "POST", body });
    const msg = errText(data.errors);
    if (msg) throw new Error("Splitwise rejected the expense: " + msg);
    const e = data.expenses?.[0];
    if (!e?.id) throw new Error("Splitwise did not confirm the new expense; check listExpenses before retrying.");
    return expense(e);
  }});

  action("deleteExpense", { async invoke({ expenseId }) {
    const data = await call("delete_expense/" + expenseId, { method: "POST", body: {} });
    const msg = errText(data.errors);
    if (!data.success) throw new Error("Splitwise did not delete expense " + expenseId + (msg ? ": " + msg : "."));
    return { deleted: true, expenseId };
  }});
});

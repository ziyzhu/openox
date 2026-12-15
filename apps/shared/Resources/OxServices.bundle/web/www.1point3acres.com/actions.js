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

const retryFetch = async (input, init, options) => {
  const retries = options?.retries ?? 3;
  const delay = options?.delay ?? 400;
  const factor = options?.factor ?? 2;
  for (let attempt = 0; ; attempt++) {
    try {
      const response = await window.fetch(input, init);
      const retryable = response.status === 408 || response.status === 429
        || (response.status >= 500 && response.status <= 599);
      if (response.ok || !retryable || attempt >= retries) return response;
      console.log(`retryFetch: status ${response.status}, attempt ${attempt + 1}/${retries}`);
    } catch (error) {
      const message = String(error?.message ?? "");
      const retryable = message.includes("Load failed")
        || message.includes("NetworkError")
        || message.includes("Failed to fetch");
      if (!retryable || attempt >= retries) throw error;
      console.log(`retryFetch: network ${JSON.stringify(message)}, attempt ${attempt + 1}/${retries}`);
    }
    await new Promise(resolve => setTimeout(resolve, delay * Math.pow(factor, attempt)));
  }
};

const API = "https://api.1point3acres.com";
const TRPC = "https://trpc.1point3acres.com/trpc";
const BBS = "https://www.1point3acres.com/bbs";
window.ox.install(({ action }) => {
    const trpc = async (proc, json) => {
        const input = { "0": { json, meta: { values: { fids: ["undefined"] } } } };
        const url = `${TRPC}/${proc}?batch=1&input=${encodeURIComponent(JSON.stringify(input))}`;
        const res = await retryFetch(url, {
            credentials: "include",
            headers: { "x-trpc-source": "web", referer: "https://www.1point3acres.com/" },
        });
        if (!res.ok)
            throw new Error(`${proc}: HTTP ${res.status}`);
        const body = await res.json();
        const err = body?.[0]?.error;
        if (err)
            throw new Error(`${proc}: ${err?.json?.message ?? "trpc error"}`);
        return body?.[0]?.result?.data?.json ?? null;
    };
    const apiJson = async (path) => {
        const res = await retryFetch(`${API}${path}`, {
            credentials: "include",
            headers: { referer: "https://visa.1point3acres.com/" },
        });
        if (!res.ok)
            throw new Error(`HTTP ${res.status} for ${path}`);
        return res.json();
    };
    const me = () => trpc("user.me", null);
    const threadFromApi = (t) => ({
        tid: String(t.tid),
        subject: t.subject ?? "",
        summary: t.summary ?? "",
        author: t.author ?? "",
        forum: t.forum_name ?? "",
        fid: t.fid ?? null,
        threadType: t.thread_type ?? "",
        replies: t.replies ?? 0,
        views: t.views ?? 0,
        dateline: t.dateline ?? 0,
        lastpost: t.lastpost ?? 0,
        url: `${BBS}/thread-${t.tid}-1-1.html`,
    });
    const threadFromSearch = (t) => ({
        tid: String(t.tid),
        subject: t.subject ?? "",
        summary: t.message ?? "",
        author: t.author ?? "",
        forum: t.forumName ?? "",
        fid: t.fid ?? null,
        threadType: "",
        replies: t.replies ?? 0,
        views: t.views ?? 0,
        dateline: t.dateline ?? 0,
        lastpost: t.dateline ?? 0,
        url: `${BBS}/thread-${t.tid}-1-1.html`,
    });
    action('login', { async invoke() {
            const destination = "https://auth.1point3acres.com/login";
            if (location.href !== new URL(destination, location.href).href)
                location.assign(destination);
            return null;
        } });
    action('listSessions', { async invoke() {
            const u = await me();
            if (u === null)
                return [];
            if (!u?.uid)
                throw Error('Unclassified account response');
            return [{ id: String(u.uid), label: String(u.username || u.uid), url: 'https://www.1point3acres.com/' }];
        } });
    action("getCurrentUser", {
        async invoke() {
            const u = await me();
            if (!u?.uid)
                throw new Error("getCurrentUser: requires sign-in");
            return {
                uid: String(u.uid),
                username: u.username ?? "",
                group: u.grouptitle ?? "",
                credits: u.credits ?? 0,
                points: u.user_count?.extcredits1 ?? 0,
                isVip: !!u.isVip,
            };
        },
    });
    action("searchThreads", {
        async invoke({ query, type = "keywords", days = 365, cursor, limit = 20 } = {}) {
            if (!query)
                throw new Error("searchThreads: query is required");
            const offset = cursor ? parseInt(cursor, 10) || 0 : undefined;
            const json = { query, type, days, fids: null, direction: "forward" };
            if (offset)
                json.cursor = offset;
            const data = await trpc("search.search", json);
            const items = (data?.data ?? []).slice(0, limit).map(threadFromSearch);
            const next = data?.cursor;
            const nextCursor = items.length >= limit && next != null ? String(next) : null;
            return { items, nextCursor };
        },
    });
    action("listThreads", {
        async invoke({ fid, typeid, cursor, limit = 20 } = {}) {
            if (!fid)
                throw new Error("listThreads: fid is required");
            const pg = cursor ? Math.max(1, parseInt(cursor, 10) || 1) : 1;
            const q = new URLSearchParams({
                ps: String(limit),
                pg: String(pg),
                with_total: "1",
                includes: "summary,options",
                order: "time_desc",
            });
            if (typeid != null)
                q.set("typeid", String(typeid));
            const body = await apiJson(`/api/forums/${encodeURIComponent(fid)}/threads?${q}`);
            if (body?.errno && body.errno !== 0)
                throw new Error(body.msg || "api error");
            const items = (body?.threads ?? []).map(threadFromApi);
            const nextCursor = items.length >= limit ? String(pg + 1) : null;
            return { items, nextCursor };
        },
    });
    action("getThread", {
        async invoke({ tid, page = 1 }) {
            if (!tid)
                throw new Error("getThread: tid is required");
            const res = await retryFetch(`${BBS}/thread-${encodeURIComponent(tid)}-${page}-1.html`, {
                credentials: "include",
            });
            if (!res.ok)
                throw new Error(`getThread: HTTP ${res.status}`);
            const html = new TextDecoder("gbk").decode(await res.arrayBuffer());
            const doc = new DOMParser().parseFromString(html, "text/html");
            const subject = doc.querySelector("#thread_subject")?.textContent?.trim() ?? "";
            const posts = [...doc.querySelectorAll("[id^='postmessage_']")].map((msg) => {
                const pid = msg.id.replace("postmessage_", "");
                const author = doc.querySelector(`#favatar${pid} .pi`)?.innerText?.trim() ?? "";
                const dateEl = doc.querySelector(`#authorposton${pid} span[title], #authorposton${pid}`);
                const date = dateEl?.getAttribute("title") || dateEl?.innerText?.trim() || "";
                return { pid, author, date, content: msg.innerText.trim() };
            });
            const pages = [...doc.querySelectorAll(".pg a.last, .pgt a.last")]
                .map((a) => parseInt((a.innerText.match(/\d+/) ?? ["0"])[0], 10))
                .reduce((a, b) => Math.max(a, b), page);
            const nextCursor = page < pages ? String(page + 1) : null;
            return { tid: String(tid), subject, page, posts, nextCursor };
        },
    });
    action("getVisaBulletin", {
        async invoke() {
            const body = await apiJson(`/visa_tracker/greencard/visa_bulletin`);
            const d = body?.data ?? {};
            const region = (it, p) => ({
                actionDate: it[`${p}_action_date`] ?? null,
                filingDate: it[`${p}_filing_date`] ?? null,
            });
            const items = (d.items ?? []).map((it) => ({
                category: it.category,
                china: region(it, "cn"),
                india: region(it, "ind"),
                mexico: region(it, "mex"),
                philippines: region(it, "phl"),
                vietnam: region(it, "vnm"),
                restOfWorld: region(it, "row"),
            }));
            return { currentMonth: d.current_month ?? "", prevMonth: d.prev_month ?? "", items };
        },
    });
    action("getH1bRankings", {
        async invoke({ by = "companies", rankBy = "fillings" } = {}) {
            const path = { companies: "top-companies", cities: "top-cities", jobs: "top-jobs" }[by];
            if (!path)
                throw new Error(`getH1bRankings: unknown by '${by}'`);
            let body;
            try {
                body = await apiJson(`/visa_tracker/h1b/${path}?rank_by=${encodeURIComponent(rankBy)}`);
            } catch (error) {
                if (/HTTP 404/.test(String(error?.message))) throw new Error("getH1bRankings: 1Point3Acres has retired its H-1B ranking tracker (endpoint returns 404); no replacement data source is available");
                throw error;
            }
            const items = (body?.data ?? []).map((r) => ({
                name: r.key,
                count: r.doc_count ?? 0,
                avgSalary: r.avg_salary ?? 0,
            }));
            return { by, rankBy, items };
        },
    });
});

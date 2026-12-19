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

(() => {
const cookie = name => {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = document.cookie.match(new RegExp(`(?:^|;\\s*)${escaped}=([^;]*)`));
  if (!match) return null;
  try {
    return decodeURIComponent(match[1]);
  } catch {
    return match[1];
  }
};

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

window.ox.install(({ action }) => {
    const IG_APP_ID = "936619743392459";
    const ASBD_ID = "359341";
    const requireCsrf = () => {
        const t = cookie("csrftoken");
        if (!t)
            throw new Error("Not signed in to instagram.com (no csrftoken cookie). Sign in first.");
        return t;
    };
    const headers = (post = false) => {
        const h = {
            "x-ig-app-id": IG_APP_ID,
            "x-asbd-id": ASBD_ID,
            "x-csrftoken": requireCsrf(),
            "x-requested-with": "XMLHttpRequest",
        };
        if (post)
            h["content-type"] = "application/x-www-form-urlencoded";
        return h;
    };
    const stripGuard = (text) => text.replace(/^for\s*\(;;\);/, "");
    const apiCall = async (path, init) => {
        const r = await retryFetch(path, { credentials: "include", ...init });
        const text = stripGuard(await r.text());
        let json;
        try {
            json = JSON.parse(text);
        }
        catch {
            throw new Error(`${path}: non-JSON response (HTTP ${r.status}) — session may have expired`);
        }
        if (!r.ok || json?.status === "fail") {
            throw new Error(`${path}: ${json?.message || `HTTP ${r.status}`}`);
        }
        return json;
    };
    const apiGet = (path) => apiCall(path, { headers: headers() });
    const apiPost = (path, body) => apiCall(path, { method: "POST", headers: headers(true), body: new URLSearchParams(body).toString() });
    const SHORTCODE_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    const shortcodeToPk = (code) => {
        let n = 0n;
        for (const ch of code) {
            const idx = SHORTCODE_ALPHABET.indexOf(ch);
            if (idx < 0)
                throw new Error(`Invalid shortcode character: ${JSON.stringify(ch)}`);
            n = n * 64n + BigInt(idx);
        }
        return n.toString();
    };
    const parseMediaId = (input) => {
        const s = String(input || "").trim();
        if (/^\d+$/.test(s))
            return s;
        const m = s.match(/\/(?:p|reel|reels|tv)\/([A-Za-z0-9_-]+)/) || s.match(/^([A-Za-z0-9_-]{5,})$/);
        if (m)
            return shortcodeToPk(m[1]);
        throw new Error(`Invalid media id, shortcode, or URL: ${JSON.stringify(input)}`);
    };
    const normalizeUsername = (raw) => {
        const s = String(raw ?? "").trim().replace(/^@+/, "").toLowerCase();
        if (!/^[a-z0-9_.]{1,30}$/.test(s)) {
            throw new Error(`Invalid Instagram username: ${JSON.stringify(raw)}`);
        }
        return s;
    };
    const pageModule = (name) => {
        try { return window.require?.(name) ?? null; } catch { return null; }
    };
    const PV = (...pairs) => Object.fromEntries(pairs.map(([n, v]) => [`__relay_internal__pv__${n}relayprovider`, v]));
    const gql = async (docId, name, variables) => {
        const lsd = pageModule("LSD")?.token;
        const dtsg = pageModule("DTSGInitialData")?.token;
        if (!lsd || !dtsg) throw new Error("Instagram page tokens unavailable; open https://www.instagram.com/ signed in and retry");
        const body = new URLSearchParams({ fb_dtsg: dtsg, lsd, fb_api_caller_class: "RelayModern", fb_api_req_friendly_name: name, variables: JSON.stringify(variables), server_timestamps: "true", doc_id: docId });
        const r = await retryFetch("/api/graphql", { method: "POST", credentials: "include", headers: { "content-type": "application/x-www-form-urlencoded", "x-csrftoken": requireCsrf(), "x-ig-app-id": IG_APP_ID, "x-fb-lsd": lsd, "x-asbd-id": ASBD_ID, "x-fb-friendly-name": name }, body: body.toString() });
        const text = stripGuard(await r.text());
        let json;
        try { json = JSON.parse(text.split("\n")[0]); } catch { throw new Error(`${name}: non-JSON response (HTTP ${r.status})`); }
        if (json?.errors?.length) throw new Error(`${name}: ${json.errors[0]?.message || "GraphQL error"}`);
        if (!json?.data) throw new Error(`${name}: empty response`);
        return json.data;
    };
    const DOC = { profile: "29442174885450179", posts: "40578418768470605", reels: "29460803340213850", topsearch: "27706427925724183" };
    const PROFILE_PV = PV(["PolarisCannesGuardianExperienceEnabled", true], ["PolarisCASB976ProfileEnabled", false], ["PolarisProfileInformTreatmentBannerEnabled", false], ["PolarisWebSchoolsEnabled", false], ["PolarisProfileRingsGradientEnabled", true], ["PolarisLegalReportEnabled", false], ["PolarisRepostsConsumptionEnabled", true], ["PolarisShortDramaEnabled", true]);
    const POSTS_PV = PV(["PolarisProductTagIndicatorEnabled", false], ["PolarisLinksInMediaEnabled", false], ["PolarisMultiCaptionCarouselEnabled", true], ["PolarisShortDramaEnabled", true], ["PolarisSEOIsCrawler", false], ["PolarisThreadsStyleCommentsEnabled", false], ["PolarisReelsRecoDebugOverlayEnabled", false]);
    const REELS_PV = PV(["PolarisProductTagIndicatorEnabled", false], ["PolarisShortDramaEnabled", true]);
    const topsearch = async (query) => {
        const data = await gql(DOC.topsearch, "PolarisSearchBoxRefetchableQuery", { data: { context: "blended", include_reel: "true", query, rank_token: "", search_session_id: crypto.randomUUID(), search_surface: "web_top_search" }, hasQuery: true });
        const conn = data?.xdt_api__v1__fbsearch__topsearch_connection;
        if (!conn) throw new Error("Instagram search: unexpected response shape");
        return conn;
    };
    const idCache = {};
    const resolveUserId = async (username) => {
        const u = normalizeUsername(username);
        if (idCache[u]) return idCache[u];
        const conn = await topsearch(u);
        let id = (conn.users || []).map((x) => x.user || x).find((x) => String(x?.username || "").toLowerCase() === u)?.pk;
        if (!id) {
            const r = await retryFetch(`/${encodeURIComponent(u)}/`, { credentials: "include" });
            if (r.status === 404) throw new Error(`Instagram user @${u} not found`);
            const html = await r.text();
            id = (html.match(/"props":\{"id":"(\d+)"/) || html.match(/"profile_id":"(\d+)"/))?.[1];
        }
        if (!id) throw new Error(`Instagram user @${u} not found`);
        return (idCache[u] = String(id));
    };
    const fetchProfile = async (username) => {
        const id = await resolveUserId(username);
        const data = await gql(DOC.profile, "PolarisProfilePageContentQuery", { enable_integrity_filters: true, id, ...PROFILE_PV });
        if (!data?.user) throw new Error(`Instagram user @${normalizeUsername(username)} not found`);
        return data.user;
    };
    const bestUrl = (versions) => {
        const c = versions?.candidates;
        return Array.isArray(c) && c.length ? c[0].url : "";
    };
    const mediaRow = (node) => {
        const m = node?.media || node;
        const owner = m?.user || m?.owner || {};
        const videoUrl = Array.isArray(m?.video_versions) && m.video_versions.length ? m.video_versions[0].url : "";
        return {
            id: String(m?.pk ?? m?.id ?? ""),
            code: m?.code || "",
            url: m?.code ? `https://www.instagram.com/p/${m.code}/` : "",
            caption: m?.caption?.text || "",
            taken_at: Number(m?.taken_at) || 0,
            media_type: Number(m?.media_type) || 0,
            product_type: m?.product_type || "",
            is_video: Boolean(videoUrl),
            like_count: Number(m?.like_count) || 0,
            comment_count: Number(m?.comment_count) || 0,
            view_count: Number(m?.play_count ?? m?.view_count) || 0,
            image_url: bestUrl(m?.image_versions2),
            video_url: videoUrl,
            accessibility_caption: m?.accessibility_caption || "",
            owner: {
                pk: String(owner?.pk ?? ""),
                username: owner?.username || "",
                full_name: owner?.full_name || "",
                is_verified: Boolean(owner?.is_verified),
            },
        };
    };
    const userRow = (u) => ({
        pk: String(u?.pk ?? u?.id ?? ""),
        username: u?.username || "",
        full_name: u?.full_name || "",
        is_verified: Boolean(u?.is_verified),
        profile_pic_url: u?.profile_pic_url || "",
    });
    const collectMedia = (root) => {
        const out = [];
        const seen = new Set();
        const recurse = (v) => {
            if (!v || typeof v !== "object")
                return;
            if (Array.isArray(v)) {
                for (const x of v)
                    recurse(x);
                return;
            }
            if (v.pk && v.code && v.media_type !== undefined) {
                const id = String(v.pk);
                if (!seen.has(id)) {
                    seen.add(id);
                    out.push(mediaRow(v));
                }
                return;
            }
            for (const x of Object.values(v))
                recurse(x);
        };
        recurse(root);
        return out;
    };
    const cleanText = value => String(value ?? "").replace(/\s+/g, " ").trim();

const usable = element => {
  if (!element || element.disabled || element.readOnly || element.type === "hidden") return false;
  if (element.closest("[hidden], [aria-hidden='true'], [inert]")) return false;
  const style = getComputedStyle(element);
  return style.display !== "none" && style.visibility !== "hidden";
};

const waitForStep = async (detectors, timeout = 15000) => {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    for (const [kind, detect] of Object.entries(detectors)) {
      const match = detect();
      if (match) return { kind, match };
    }
    await new Promise(resolve => setTimeout(resolve, 200));
  }
  return { kind: "unknown", match: null };
};

const typeInto = (field, value) => {
  field.focus();
  field.select?.();
  if (!document.execCommand("insertText", false, value) || field.value !== value) {
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), "value").set.call(field, value);
    field.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText", data: value }));
  }
  field.dispatchEvent(new Event("change", { bubbles: true }));
};

const pageError = (root = document) => [...root.querySelectorAll("[role='alert'], [aria-live='assertive'], [aria-live='polite']")]
  .filter(usable)
  .map(element => cleanText(element.innerText))
  .filter(Boolean)
  .join(" | ")
  .slice(0, 200);
const instagramChoice=label=>[...document.querySelectorAll('[role="button"],button,a')].find(e=>usable(e)&&cleanText(e.textContent)===label);
const instagramLoginStep=async()=>waitForStep({challenge:()=>[...document.querySelectorAll('input[autocomplete="one-time-code"],iframe[src*="captcha"]')].find(usable),credentials:()=>{const username=document.querySelector('input[name="username"]'),password=document.querySelector('input[name="password"]'),root=username?.closest('form'),submit=root?.querySelector('button[type="submit"]');return usable(username)&&usable(password)&&submit&&root?.contains(password)?{username,password,submit,root}:null;},existingAccount:()=>{const d=document.querySelector('[role="dialog"]');return d?[...d.querySelectorAll('[role="button"],button,a')].find(e=>usable(e)&&cleanText(e.textContent)==='Log into an Existing Account'):null;},switchAccounts:()=>instagramChoice('Switch accounts'),menu:()=>[...document.querySelectorAll('a')].find(e=>usable(e)&&e.querySelector('[aria-label="Settings"]'))});
const prepareInstagramLogin=async()=>{
        const visible = usable;
        const ready = () => [...document.querySelectorAll('input[type=password]')].filter(visible).some(password => {
            const root=password.closest('form')||password.closest('[role=dialog]');
            const username=[...root?.querySelectorAll('input[name=username]')||[]].find(visible);
            const submit=root?.querySelector('button[type=submit],input[type=submit]');
            if(!username||!submit||submit.closest('[hidden],[aria-hidden=true],[inert]'))return false;
            const style=getComputedStyle(submit);
            return style.display!=='none'&&style.visibility!=='hidden';
        });
        const findSwitch = () => [...document.querySelectorAll('[role=button]')].find(e => visible(e) && e.textContent.trim() === 'Switch accounts');
        const deadline = Date.now() + 18000;
        let openedMenu = false, openedSwitch = false, openedAnother = false;
        while (Date.now() < deadline) {
            const picker = [...document.querySelectorAll('[role=dialog]')].find(e => visible(e) && [...e.querySelectorAll('[role=button],button,a')].some(c => visible(c) && c.textContent.trim() === 'Log into an Existing Account'));
            if (ready() || picker) return null;
            const another = [...document.querySelectorAll('[role=button],button,a')].find(e => visible(e) && e.textContent.trim() === 'Use another profile');
            if (another && !openedAnother) { another.click(); openedAnother = true; }
            const switcher = findSwitch();
            if (switcher && !openedSwitch) { switcher.click(); openedSwitch = true; }
            else if (!openedMenu && !openedSwitch) {
                const menu = [...document.querySelectorAll('a')].find(e => visible(e) && e.querySelector('[aria-label=Settings]'));
                if (menu) { menu.click(); openedMenu = true; }
            }
            await new Promise(resolve => setTimeout(resolve, 200));
        }
        throw Error('Instagram sign-in controls did not appear; account switching was not completed.');
    };
action('login',{async invoke(input,context){if(!input?.account)return prepareInstagramLogin();const step=await instagramLoginStep();if(step.kind==='unknown'&&!input?.account)throw Error('Instagram sign-in controls not ready; automatic login stopped.');if(!input.account)return null;if(step.kind==='menu'){step.match.click();await waitForStep({switchAccounts:()=>instagramChoice('Switch accounts')});return null;}if(step.kind==='switchAccounts'){step.match.click();await waitForStep({existingAccount:()=>instagramChoice('Log into an Existing Account')});return null;}if(step.kind==='existingAccount'){step.match.click();await waitForStep({password:()=>document.querySelector('input[name="password"]')});return null;}if(step.kind!=='credentials')return null;if(pageError(step.match.root))throw Error('Instagram sign-in reports an error; stopped without retrying.');const account=await context.secret(input.account);typeInto(step.match.username,account.username);typeInto(step.match.password,account.password);const ready=await waitForStep({submit:()=>usable(step.match.submit)?step.match.submit:null},5000);if(ready.kind!=='submit')throw Error('Instagram login button unavailable.');ready.match.click();return null;}});
const discoverAuthenticatedSessions = async () => {
            const r = await fetch('/', { credentials: 'include', cache: 'no-store' });
            if (!r.ok)
                throw Error('Instagram account HTTP ' + r.status);
            const u = new URL(r.url);
            if (u.origin !== 'https://www.instagram.com')
                throw Error('Unexpected Instagram origin');
            if (u.pathname.startsWith('/accounts/login'))
                return [];
            const d = new DOMParser().parseFromString(await r.text(), 'text/html');
            const pending = [...d.scripts].filter(s => s.type === 'application/json' && s.textContent.includes('PolarisViewer')).map(s => JSON.parse(s.textContent));
            const viewers = [];
            while (pending.length) {
                const node = pending.pop();
                if (Array.isArray(node) && node[0] === 'PolarisViewer')
                    viewers.push(node[2]);
                else if (node && typeof node === 'object')
                    pending.push(...Object.values(node));
            }
            if (viewers.length !== 1)
                throw Error('Instagram current account identity unavailable');
            const viewer = viewers[0];
            if (viewer?.data === null && viewer.id === null)
                return [];
            if (typeof viewer?.id !== 'string' || !/^[1-9][0-9]+$/.test(viewer.id) || viewer.data?.id !== viewer.id)
                throw Error('Instagram current account identity unavailable');
            return [{ id: viewer.id, label: viewer.data.username || viewer.id, url: 'https://www.instagram.com/' }];

    };
    action('listSessions', { invoke: discoverAuthenticatedSessions });
    action('logout', { async invoke(args) {
        const sessions=await discoverAuthenticatedSessions();if(sessions.length!==1)throw Error('A single authenticated Instagram account is required.');const session=sessions[0];
        const r = await fetch('/', {credentials:'include',cache:'no-store'});
        if(!r.ok) throw Error('Cannot verify current account before sign-out.');
        const d = new DOMParser().parseFromString(await r.text(),'text/html');
        const pending=[...d.scripts].filter(s=>s.type==='application/json' && s.textContent.includes('PolarisViewer')).map(s=>JSON.parse(s.textContent));
        const viewers=[];
        while(pending.length){const n=pending.pop();if(Array.isArray(n)&&n[0]==='PolarisViewer')viewers.push(n[2]);else if(n&&typeof n==='object')pending.push(...Object.values(n));}
        if(viewers.length!==1 || viewers[0]?.id!==session.id)throw Error('Current account changed; sign-out stopped.');
        const visible=e=>!!e && e.getClientRects().length>0;
        const close=[...document.querySelectorAll('[role=dialog] [role=button], [role=dialog] button')].find(e=>visible(e)&&e.querySelector('[aria-label=Close]'));
        if(close)close.click();
        const deadline=Date.now()+12000;let opened=false;
        while(Date.now()<deadline){
          const targets=[...document.querySelectorAll('[role=button]')].filter(e=>visible(e)&&e.innerText.trim()==='Log out');
          if(targets.length===1){await inboxIdentity(session);targets[0].click();return {requested:true};}
          if(!opened){const menu=[...document.querySelectorAll('a')].find(e=>visible(e)&&e.querySelector('[aria-label=Settings]'));if(menu){menu.click();opened=true;}}
          await new Promise(resolve=>setTimeout(resolve,200));
        }
        throw Error('Instagram Log out control was not available; no logout click was made.');
    } });
    const inboxIdentity = async session => {
        if(!session?.id || !session?.label)throw Error('Select an authenticated Instagram account.');
        const r=await fetch('/',{credentials:'include',cache:'no-store'});
        if(!r.ok)throw Error('Instagram identity HTTP '+r.status);
        const d=new DOMParser().parseFromString(await r.text(),'text/html');
        const pending=[...d.scripts].filter(s=>s.type==='application/json'&&s.textContent.includes('PolarisViewer')).map(s=>JSON.parse(s.textContent));const viewers=[];
        while(pending.length){const n=pending.pop();if(Array.isArray(n)&&n[0]==='PolarisViewer')viewers.push(n[2]);else if(n&&typeof n==='object')pending.push(...Object.values(n));}
        if(viewers.length!==1||viewers[0]?.id!==session.id||viewers[0]?.data?.username!==session.label)throw Error('Instagram account changed; action stopped.');
    };
    const waitInbox = async session => {
        const end=Date.now()+20000;
        while(Date.now()<end){
            const headings=[...document.querySelectorAll('h1,h2,[role=heading]')];
            const own=headings.find(e=>cleanText(e.textContent)===session.label);
            const businessTabs=[...document.querySelectorAll('[role=tab]')].map(e=>cleanText(e.textContent));
            if(own&&(headings.some(e=>cleanText(e.textContent)==='Messages')||(businessTabs.includes('Primary')&&businessTabs.includes('General'))))return own;
            await new Promise(r=>setTimeout(r,200));
        }
        throw Error('Instagram inbox did not load for the selected account.');
    };
    action('listInbox',{async invoke(args){
        const sessions=await discoverAuthenticatedSessions();if(sessions.length!==1)throw Error('A single authenticated Instagram account is required.');const session=sessions[0];
        await inboxIdentity(session);await waitInbox(session);
        const close=[...document.querySelectorAll('[role=dialog] [role=button], [role=dialog] button')].find(e=>e.querySelector('[aria-label=Close]'));
        if(close)close.click();
        if(args.tab){
            const automation=createEmbeddedAutomation({timeout:5000});
            const tab=automation.getByRole('tab',{name:args.tab,exact:true});
            const selected=await tab.getAttribute('aria-selected');
            if(selected!=='true'){
                const before=[...document.querySelectorAll('[role=button]')].filter(e=>e.querySelector('img')&&e.innerText.includes('·')).map(e=>e.textContent).join('|');
                await tab.click();
                const deadline=Date.now()+8000;let changed=false;
                while(Date.now()<deadline){
                    if(args.tab==='Requests'&&location.pathname==='/direct/requests/'){changed=true;break;}
                    const current=[...document.querySelectorAll('[role=button]')].filter(e=>e.querySelector('img')&&e.innerText.includes('·')).map(e=>e.textContent).join('|');
                    if(current!==before&&[...document.querySelectorAll('[role=tab]')].some(e=>cleanText(e.textContent)===args.tab&&e.getAttribute('aria-selected')==='true')){changed=true;break;}
                    await new Promise(r=>setTimeout(r,150));
                }
                if(!changed)throw Error('Selected inbox tab data did not become distinguishable from prior tab; coverage unavailable');
            }
            if(args.tab==='Requests'){
                const end=Date.now()+6000;
                while(Date.now()<end){
                    const heading=[...document.querySelectorAll('h1,h2,[role=heading]')].some(e=>cleanText(e.textContent)==='Message requests');
                    const zero=[...document.querySelectorAll('button,[role=button]')].some(e=>cleanText(e.textContent)==='Delete all 0');
                    if(heading&&zero){await inboxIdentity(session);return {account:session.label,items:[],nextCursor:null,coverage:'requests_page_reports_Delete_all_0; hidden_requests_not_checked; no_request_accepted_or_thread_opened'};}
                    await new Promise(r=>setTimeout(r,150));
                }
                throw Error('Requests page is not a verified zero-count state; request rows require additional extraction support');
            }
        }
        const end=Date.now()+12000;let rows=[];
        while(Date.now()<end){
          const sample=[...document.querySelectorAll('[role=button]')].find(e=>e.querySelector('img')&&e.innerText.includes('·'));
          if(sample){let container=sample.parentElement;for(let i=0;container&&i<7;i++,container=container.parentElement){if(container.querySelectorAll('[role=button]').length>=1&&!container.querySelector('h1,h2,[role=heading]')){const candidate=[...container.querySelectorAll('[role=button]')].filter(e=>e.querySelector('img')&&e.innerText.trim());if(candidate.length>rows.length)rows=candidate;}}}
          if(rows.length)break;
          await new Promise(r=>setTimeout(r,200));
        }
        if(!rows.length)throw Error('No verified conversation list was found; an empty inbox cannot be inferred.');
        const limit=Math.min(30,Math.max(1,Number(args.limit)||20));
        const items=rows.slice(0,limit).map(e=>{const lines=e.innerText.split('\n').map(s=>s.trim()).filter(Boolean);return {title:lines[0]||'',preview:lines.slice(1).join(' ')};});
        await inboxIdentity(session);
        return {account:session.label,items,nextCursor:null,coverage:'visible_recent_previews_only; tab='+([...document.querySelectorAll('[role=tab]')].find(e=>e.getAttribute('aria-selected')==='true')?.innerText.trim()||'inbox')+'; older messages, other tabs, thread details, and requests not checked'};
    }});

    const inventoryPause=(ms=120)=>new Promise(r=>setTimeout(r,ms));
    const inventoryList=()=>[...document.querySelectorAll('[data-thumb]')].map(t=>t.parentElement).find(c=>c&&c.clientHeight>180&&/auto|scroll/.test(getComputedStyle(c).overflowY)&&c.querySelector('[role=button][tabindex="0"] img'));
    const inventorySlots=c=>[...c.firstElementChild?.firstElementChild?.firstElementChild?.children||[]];
    function inventoryRows(c){const bounds=c.getBoundingClientRect();return inventorySlots(c).flatMap((slot,i)=>{const r=slot.getBoundingClientRect(), e=slot.querySelector('[role=button][tabindex="0"]');if(!e||!e.querySelector('img')||r.top<bounds.top-3||r.bottom>bounds.bottom+3)return [];const lines=e.innerText.split('\n').map(cleanText).filter(Boolean); return lines.length>=2?[{position:i+1,title:lines[0],preview:lines.slice(1).join(' ')}]:[];});}
    action('scanInboxInventory',{async invoke({limit=120}){
        const [s]=await discoverAuthenticatedSessions(); if(!s)throw Error('Instagram authenticated identity unavailable');await waitInbox(s);
        let c; const until=Date.now()+4000;while(Date.now()<until&&!(c=inventoryList()))await inventoryPause();if(!c)throw Error('Instagram inbox scroll container did not load');
        const seen=new Map(),end=Date.now()+15000;let stagnation=0,lastHeight=0,slots=0,coverage='bounded_scroll_no_terminal_evidence';
        const original=c.scrollTop;c.scrollTop=0;
        try{while(Date.now()<end){await inventoryPause(250);if(!c.isConnected)throw Error('Inbox scroll pane changed during scan');let entries=inventoryRows(c);for(const e of entries)seen.set(e.position,e);slots=inventorySlots(c).length;
        if(seen.size>=limit){coverage='scan_limit_reached_no_terminal_evidence';break;}
        if(c.scrollTop+c.clientHeight>=c.scrollHeight-3){if(lastHeight===c.scrollHeight)stagnation++;else stagnation=0;lastHeight=c.scrollHeight;
        if(stagnation>=5){coverage=inventorySlots(c).slice(-1).some(x=>x.querySelector('[data-visualcompletion="loading-state"],[role="status"]'))?'bottom_loading_sentinel_persisted_no_terminal_evidence':'scroll_bottom_reached_no_server_terminal_evidence';break;}}
        else c.scrollTop=Math.min(c.scrollHeight-c.clientHeight,c.scrollTop+Math.max(72,c.clientHeight-150));
        }}finally{if(c.isConnected)c.scrollTop=original;}
        await inboxIdentity(s);return {account:s.label,items:[...seen.values()].sort((a,b)=>a.position-b.position).slice(0,limit),nextCursor:null,coverage,slots};
    }});

    action('openInboxThread',{async invoke({position,title}){
        const [s]=await discoverAuthenticatedSessions();if(!s)throw Error('Instagram authenticated identity unavailable');
        if(location.pathname!=='/direct/inbox/')throw Error('Start from the main Instagram inbox without a thread open');await waitInbox(s);
        let c;const start=Date.now()+3500;while(Date.now()<start&&!(c=inventoryList()))await inventoryPause();if(!c)throw Error('Instagram inbox scroll container did not load');
        const slot=inventorySlots(c)[position-1];if(!slot)throw Error('Inventory position is no longer available');slot.scrollIntoView({block:'center'});
        const end=Date.now()+3500;let hit;while(Date.now()<end){const row=inventoryRows(c).find(r=>r.position===position);if(row){if(row.title!==title)throw Error('Thread title changed at the selected inventory position; no thread opened');hit=slot.querySelector('[role=button][tabindex="0"]');break;}await inventoryPause();}
        if(!hit||!hit.isConnected)throw Error('The exact thread row did not load; no thread opened');
        await inboxIdentity(s);hit.click();const verify=Date.now()+6500;while(Date.now()<verify){if(/^\/direct\/t\/[^/]+\/?$/.test(location.pathname))return {account:s.label,title,url:location.origin+location.pathname};await inventoryPause();}
        throw Error('Thread click dispatched but the thread route was not verified; do not replay before checking state');
    }});

    action('readOpenInboxThread',{async invoke({url}){
        const [s]=await discoverAuthenticatedSessions();if(!s)throw Error('Instagram authenticated identity unavailable');
        const u=new URL(url);if(u.origin!==location.origin||u.pathname!==location.pathname||!/^\/direct\/t\/[^/]+\/$/.test(u.pathname))throw Error('Exact approved Instagram thread is not open');
        const end=Date.now()+6000;let articles=[];while(Date.now()<end){articles=[...document.querySelectorAll('main [role=article]')].filter(usable);if(articles.length&&document.querySelector('[role=textbox][contenteditable=true]'))break;await inventoryPause();}if(!articles.length)throw Error('Rendered chat message articles were not found');
        const pane=articles[0].closest('main');const isDate=t=>/^(?:(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) \d{1,2}, \d{4}, \d{1,2}:\d{2}\s?[AP]M|(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun) \d{1,2}:\d{2}\s?[AP]M|\d{1,2}:\d{2}\s?[AP]M)$/.test(t);
        let date='';const items=[];for(const e of pane.querySelectorAll('span,[role=article]')){if(!usable(e))continue;if(e.getAttribute('role')!=='article'){if(!e.closest('[role=article]')&&isDate(cleanText(e.innerText)))date=cleanText(e.innerText);continue;}
        let direction='unknown';const group=e.closest('[role=group]');for(let n=e.parentElement;n&&n!==group;n=n.parentElement){const css=getComputedStyle(n);if(css.display==='flex'&&css.alignItems==='flex-end'&&['flex-end','flex-start'].includes(css.justifyContent)){direction=css.justifyContent==='flex-end'?'outgoing':'incoming';break;}}
        const text=cleanText(e.innerText).slice(0,1500);items.push({direction,text,date,media:!!e.querySelector('img,video,audio,[role=img]')});}
        await inboxIdentity(s);return {account:s.label,url:u.origin+u.pathname,items:items.slice(-30),loaded:items.length,coverage:'rendered_messages_only_no_older_history_or_individual_timestamps_verified'};
    }});
    action('readRequestFolder',{async invoke({folder}){
        const [s]=await discoverAuthenticatedSessions();if(!s)throw Error('Instagram authenticated identity unavailable');
        const hidden=folder==='hidden', route=hidden?'/direct/requests/hidden/':'/direct/requests/', heading=hidden?'Hidden requests':'Message requests';
        if(location.pathname!==route)throw Error('Open the exact Instagram request folder route before reading');
        const end=Date.now()+6000;while(Date.now()<end){const h=[...document.querySelectorAll('h1,h2,[role=heading]')].find(e=>usable(e)&&cleanText(e.textContent)===heading);const counts=[...document.querySelectorAll('button,[role=button]')].filter(usable).map(e=>cleanText(e.textContent).match(/^Delete all (\d+)$/)?.[1]).filter(x=>x!==undefined);if(h&&counts.length&&new Set(counts).size===1){await inboxIdentity(s);return {account:s.label,folder,count:Number(counts[0]),url:location.origin+route};}await inventoryPause();}throw Error('Request heading or explicit count did not load');
    }});
    action('switchAccount',{async invoke({username}){
        const sessions=await discoverAuthenticatedSessions();if(sessions.length!==1)throw Error('A single authenticated Instagram account is required.');const session=sessions[0];
        await inboxIdentity(session);const own=await waitInbox(session);const target=normalizeUsername(username);
        if(target===session.label)return {requested:false,username:target};
        const picker=own.closest('[role=button]');if(!picker)throw Error('Account picker button unavailable.');
        if(![...document.querySelectorAll('[role=dialog]')].some(e=>e.innerText.includes('Log into an Existing Account')))picker.click();
        const end=Date.now()+8000;
        while(Date.now()<end){
          const nodes=[...document.querySelectorAll('[role=dialog] [role=button]')].filter(e=>!e.closest('[aria-hidden=true],[inert]')&&e.innerText.trim()===target&&!([...e.querySelectorAll('[role=button]')].some(c=>c.innerText.trim()===target)));
          if(nodes.length===1){await inboxIdentity(session);nodes[0].click();return {requested:true,username:target};}
          await new Promise(r=>setTimeout(r,200));
        }
        const labels=[...document.querySelectorAll('[role=dialog] [role=button]')].map(e=>e.innerText.trim()).filter(t=>/^[A-Za-z0-9_.]{1,30}$/.test(t));throw Error('Account selection unavailable or ambiguous. Available account controls: '+[...new Set(labels)].join(', '));
    }});

    action('listStoryTray',{async invoke({limit=30}){const end=Date.now()+18000;while(Date.now()<end){const rows=[...document.querySelectorAll('[aria-label^="Story by "]')];if(rows.length)return {items:rows.slice(0,limit).map(e=>({username:(e.getAttribute('aria-label').match(/^Story by (.*), (?:not seen|seen)$/)||[])[1]||e.innerText.trim(),id:e.getAttribute('aria-label'),latest:null,seen:null})),nextCursor:null};await new Promise(r=>setTimeout(r,200));}throw Error('Story tray controls did not load; coverage unavailable.');}});
    action('viewStory',{async invoke({username}){const end=Date.now()+18000;let target;while(Date.now()<end){target=[...document.querySelectorAll('[role="button"],button')].find(e=>(e.getAttribute('aria-label')||'').startsWith('Story by '+username+', '));if(target)break;await new Promise(r=>setTimeout(r,200));}if(!target)throw Error('Requested account is not in the loaded story buttons; no view opened.');target.click();const deadline=Date.now()+18000;let confirmed=false;while(Date.now()<deadline){if(location.pathname.startsWith('/stories/'+username+'/')){const confirmation=[...document.querySelectorAll('button,[role=button],a')].find(e=>usable(e)&&e.textContent.trim()==='View story');if(confirmation&&!confirmed){confirmation.click();confirmed=true;}const ready=!!document.querySelector('[aria-label="Pause"],[aria-label="Play"],[placeholder^="Reply to"]');const imgs=[...document.images].filter(e=>e.naturalWidth>300&&e.naturalHeight>300&&usable(e));const vids=[...document.querySelectorAll('video')].filter(usable);if(ready&&!document.body.innerText.includes('View as ')&&document.body.innerText.trim().startsWith(username+'\n')&&(imgs.length||vids.length)){const pause=[...document.querySelectorAll('[aria-label="Pause"]')].map(e=>e.closest('button,[role="button"]')).find(Boolean);if(pause)pause.click();vids.forEach(v=>v.pause());return {url:location.href,text:(document.querySelector('main')?.innerText||document.body.innerText).slice(0,5000),images:imgs.map(e=>({url:e.currentSrc||e.src,alt:e.alt||''})),video:vids.length>0};}}await new Promise(r=>setTimeout(r,100));}throw Error('Story view was requested but rendered media could not be verified. Inspect current state before retrying.');}});
    action('getStoryPage',{async invoke(){return {url:location.href,text:document.body.innerText.slice(-6000),controls:[...document.querySelectorAll('[aria-label]')].map(e=>e.getAttribute('aria-label')).slice(-50),images:[...document.images].filter(e=>e.naturalWidth>300&&usable(e)).map(e=>({url:e.currentSrc||e.src,alt:e.alt||'',width:e.clientWidth,height:e.clientHeight}))};}});
    action('confirmStoryView',{async invoke(){if(!location.pathname.startsWith('/stories/'))throw Error('Not a story page');const end=Date.now()+15000;let clicked=false;while(Date.now()<end){const b=[...document.querySelectorAll('button,[role=button],a')].find(e=>usable(e)&&e.textContent.trim()==='View story');if(b&&!clicked){b.click();clicked=true;}const images=[...document.images].filter(e=>e.naturalWidth>300&&usable(e));if(clicked&&!document.body.innerText.includes('View as ')&&(images.length||document.querySelector('[aria-label="Video player"]'))){document.querySelector('video')?.pause();const pause=document.querySelector('[aria-label="Pause"]')?.closest('button,[role=button]');if(pause)pause.click();return {url:location.href,text:document.body.innerText.slice(-6000),controls:[...document.querySelectorAll('[aria-label]')].map(e=>e.getAttribute('aria-label')).slice(-50),images:images.map(e=>({url:e.currentSrc||e.src,alt:e.alt||'',width:e.clientWidth,height:e.clientHeight}))};}await new Promise(r=>setTimeout(r,150));}throw Error('Story confirmation outcome uncertain; do not repeat without inspection');}});
    action("getProfile", {
        async invoke({ username } = {}) {
            const u = await fetchProfile(username || "");
            return {
                pk: String(u.pk ?? u.id ?? ""),
                username: u.username || "",
                full_name: u.full_name || "",
                biography: u.biography || "",
                is_private: Boolean(u.is_private),
                is_verified: Boolean(u.is_verified),
                is_business: Boolean(u.is_business ?? u.is_business_account),
                follower_count: Number(u.follower_count ?? u.edge_followed_by?.count) || 0,
                following_count: Number(u.following_count ?? u.edge_follow?.count) || 0,
                media_count: Number(u.media_count ?? u.edge_owner_to_timeline_media?.count) || 0,
                category: u.category || u.category_name || "",
                external_url: u.external_url || u.bio_links?.[0]?.url || "",
                profile_pic_url: u.hd_profile_pic_url_info?.url || u.profile_pic_url_hd || u.profile_pic_url || "",
                url: `https://www.instagram.com/${u.username || ""}/`,
            };
        },
    });
    action("listUserPosts", {
        async invoke({ username, cursor, limit } = {}) {
            const u = normalizeUsername(username || "");
            const count = Math.min(Math.max(Number(limit) || 12, 1), 50);
            const vars = { data: { count, include_reel_media_seen_timestamp: true, include_relationship_info: true, latest_besties_reel_media: true, latest_reel_media: true }, username: u, ...POSTS_PV };
            if (cursor) Object.assign(vars, { after: cursor, first: count });
            const data = await gql(DOC.posts, "PolarisProfilePostsQuery", vars);
            const conn = data?.xdt_api__v1__feed__user_timeline_graphql_connection;
            if (!conn) throw new Error(`Could not read posts for @${u} (private, missing, or unavailable)`);
            return {
                items: (conn.edges || []).map((e) => mediaRow(e.node)).slice(0, count),
                nextCursor: conn.page_info?.has_next_page ? conn.page_info.end_cursor || null : null,
            };
        },
    });
    action("listUserReels", {
        async invoke({ username, cursor, limit } = {}) {
            const id = await resolveUserId(username || "");
            const page_size = Math.min(Math.max(Number(limit) || 12, 1), 50);
            const vars = { data: { include_feed_video: true, page_size, target_user_id: id }, user_id: id, ...REELS_PV };
            if (cursor) Object.assign(vars, { after: cursor, first: page_size });
            const data = await gql(DOC.reels, "PolarisProfileReelsTabContentQuery", vars);
            const conn = data?.fetch__XDTUserDict?.clips_connection;
            if (!conn) throw new Error(`Could not read reels for @${normalizeUsername(username || "")}`);
            return {
                items: (conn.edges || []).map((e) => mediaRow(e.node?.media || e.node)).slice(0, page_size),
                nextCursor: conn.page_info?.has_next_page ? conn.page_info.end_cursor || null : null,
            };
        },
    });
    action("getPost", {
        async invoke({ id } = {}) {
            const pk = parseMediaId(id || "");
            const json = await apiGet(`/api/v1/media/${pk}/info/`);
            const item = json?.items?.[0];
            if (!item)
                throw new Error(`media ${pk} not found`);
            return mediaRow(item);
        },
    });
    action("listPostComments", {
        async invoke({ id, cursor } = {}) {
            const pk = parseMediaId(id || "");
            const qs = new URLSearchParams({ can_support_threading: "true", permalink_enabled: "false" });
            if (cursor)
                qs.set("min_id", cursor);
            const json = await apiGet(`/api/v1/media/${pk}/comments/?${qs.toString()}`);
            return {
                items: (json?.comments || []).map((c) => ({
                    id: String(c?.pk ?? ""),
                    text: c?.text || "",
                    username: c?.user?.username || "",
                    like_count: Number(c?.comment_like_count) || 0,
                    reply_count: Number(c?.child_comment_count) || 0,
                    created_at: Number(c?.created_at) || 0,
                })),
                nextCursor: json?.has_more_comments ? json?.next_min_id || null : null,
            };
        },
    });
    const KEYWORD_SEARCH_DOC_ID = "30002314729354907";
    const keywordSearch = async ({ query, limit = 10, cursor } = {}) => {
        const q = String(query ?? "").trim();
        if (!q) throw new Error("query is required");
        const n = Math.max(1, Math.min(50, Number(limit) || 10));
        let state = { sid: crypto.randomUUID(), after: null, q };
        if (cursor) {
            try { state = JSON.parse(atob(cursor)); } catch { throw new Error("Invalid cursor"); }
            if (state.q !== q) throw new Error("cursor belongs to a different query");
        }
        const lsd = pageModule("LSD")?.token;
        const dtsg = pageModule("DTSGInitialData")?.token;
        if (!lsd || !dtsg) throw new Error("Instagram page tokens unavailable; open https://www.instagram.com/ signed in and retry");
        const items = [];
        const seen = new Set();
        let after = state.after, hasNext = true;
        for (let page = 0; page < 5 && items.length < n && hasNext; page++) {
            const variables = { query: q, search_session_id: state.sid, serp_session_id: state.sid };
            if (after) variables.after = after;
            const body = new URLSearchParams({ fb_dtsg: dtsg, lsd, fb_api_caller_class: "RelayModern", fb_api_req_friendly_name: "PolarisKeywordSearchExplorePageRelayQuery", variables: JSON.stringify(variables), server_timestamps: "true", doc_id: KEYWORD_SEARCH_DOC_ID });
            const r = await retryFetch("/api/graphql", { method: "POST", credentials: "include", headers: { "content-type": "application/x-www-form-urlencoded", "x-csrftoken": requireCsrf(), "x-ig-app-id": IG_APP_ID, "x-fb-lsd": lsd, "x-asbd-id": ASBD_ID, "x-fb-friendly-name": "PolarisKeywordSearchExplorePageRelayQuery" }, body: body.toString() });
            const text = stripGuard(await r.text());
            let json;
            try { json = JSON.parse(text.split("\n")[0]); } catch { throw new Error(`keyword search: non-JSON response (HTTP ${r.status})`); }
            if (json?.errors?.length) throw new Error(`keyword search: ${json.errors[0]?.message || "GraphQL error"}`);
            const serp = json?.data?.xdt_fbsearch__top_serp_graphql;
            if (!serp) throw new Error("keyword search: unexpected response shape (search query may have changed)");
            for (const row of collectMedia(serp.edges || [])) {
                if (!seen.has(row.id)) { seen.add(row.id); items.push(row); }
            }
            hasNext = Boolean(serp.page_info?.has_next_page);
            after = serp.page_info?.end_cursor || null;
            if (!after) hasNext = false;
        }
        const out = items.slice(0, n);
        const nextCursor = (hasNext || items.length > n) && after ? btoa(JSON.stringify({ sid: state.sid, after, q })) : null;
        return { items: out, nextCursor };
    };
    action("search", {
        async invoke(input = {}) {
            const { items, nextCursor } = await keywordSearch(input);
            return {
                items: items.map((m) => {
                    const caption = cleanText(m.caption);
                    const who = m.owner.username ? `@${m.owner.username}` : "Instagram";
                    return {
                        title: `${who}: ${caption ? caption.slice(0, 90) : (m.is_video ? "Reel" : "Post")}`,
                        url: m.url || null,
                        snippet: caption ? caption.slice(0, 400) : null,
                        id: m.code || m.id,
                        data: m,
                    };
                }),
                nextCursor,
                scope: "Instagram posts and reels (keyword search, ranked)",
                coverage: nextCursor ? "partial" : "unknown",
            };
        },
    });
    action("searchUsers", {
        async invoke({ query } = {}) {
            const q = String(query ?? "").trim();
            if (!q)
                throw new Error("query is required");
            const json = await topsearch(q);
            return {
                items: (json?.users || []).map((x) => userRow(x.user || x)),
                nextCursor: null,
            };
        },
    });
    action("listExplore", {
        async invoke({ cursor } = {}) {
            const qs = new URLSearchParams({
                include_fixed_destinations: "true",
                is_nonpersonalized_explore: "false",
                is_prefetch: "false",
                module: "explore_popular",
                omit_cover_media: "false",
                max_id: cursor || "0",
            });
            const json = await apiGet(`/api/v1/discover/web/explore_grid/?${qs.toString()}`);
            return {
                items: collectMedia(json?.sectional_items || json?.items || []),
                nextCursor: json?.more_available ? json?.next_max_id || null : null,
            };
        },
    });
});

})();

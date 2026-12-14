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

const MJ = "https://www.midjourney.com";
const CDN = "https://cdn.midjourney.com";
const H = { "x-csrf-protection": "1" };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function api(path, init = {}) {
  const res = await fetch(MJ + path, { credentials: "include", ...init, headers: { ...H, ...(init.body ? { "Content-Type": "application/json" } : {}), ...(init.headers || {}) } });
  let body = null;
  try { body = await res.json(); } catch {}
  if (!res.ok) {
    const err = new Error("Midjourney " + path.split("?")[0] + " failed: HTTP " + res.status + (body && body.error ? " – " + body.error : ""));
    err.status = res.status;
    throw err;
  }
  return body;
}

async function account() {
  const c = await api("/api/user-account-credits");
  if (!c || typeof c.user_id !== "string" || !c.user_id) throw new Error("Midjourney account response missing user_id");
  return c;
}

const isVirtualUpscale = (et) => /^diffusion_upsample_v\d+_virtual$/.test(et || "");

function imageUrlsFor(id, eventType, batchSize, parentId, parentGrid) {
  if (isVirtualUpscale(eventType) && parentId != null && parentGrid != null) return [CDN + "/" + parentId + "/0_" + parentGrid + ".png"];
  const n = /^diffusion_upsample/.test(eventType || "") ? 1 : (batchSize || 4);
  return Array.from({ length: n }, (_, i) => CDN + "/" + id + "/0_" + i + ".png");
}

function normalizeJob(j) {
  const status = j.current_status ?? "completed";
  const isVideo = /video/.test(j.event_type || "");
  return {
    id: String(j.id),
    prompt: j.full_command ?? (typeof j.prompt === "string" ? j.prompt : null),
    status,
    jobType: j.job_type ?? null,
    width: typeof j.width === "number" ? j.width : null,
    height: typeof j.height === "number" ? j.height : null,
    batchSize: typeof j.batch_size === "number" ? j.batch_size : null,
    enqueueTime: j.enqueue_time ?? null,
    imageUrls: status === "completed" && !isVideo ? imageUrlsFor(j.id, j.event_type, j.batch_size, j.parent_id, j.parent_grid) : [],
    videoUrls: status === "completed" && isVideo ? Array.from({ length: j.batch_size || 4 }, (_, i) => CDN + "/video/" + j.id + "/" + i + ".mp4") : [],
    url: MJ + "/jobs/" + j.id,
  };
}

function promptText(p) {
  if (typeof p === "string") return p;
  if (p && Array.isArray(p.decodedPrompt)) return p.decodedPrompt.map((x) => x && x.content).filter(Boolean).join(" ").trim() || null;
  return null;
}

function normalizeFeed(j) {
  const isVideo = j.type === "video" || /video/.test(j.event_type || "");
  const n = Array.isArray(j.items) && j.items.length ? j.items.length : 4;
  return {
    id: String(j.id),
    type: j.type ?? null,
    prompt: promptText(j.prompt),
    author: j.display_name || null,
    width: typeof j.width === "number" ? j.width : null,
    height: typeof j.height === "number" ? j.height : null,
    imageUrls: isVideo ? [] : imageUrlsFor(j.id, j.event_type, n, j.parent_id, j.parent_grid),
    videoUrl: isVideo ? CDN + "/video/" + j.id + "/0.mp4" : null,
    url: MJ + "/jobs/" + j.id,
  };
}

async function jobStatus(ids) {
  const r = await api("/api/job-status", { method: "POST", body: JSON.stringify({ jobIds: ids, _frontend_source: "useJobSubmitter_fetchJobStatus" }) });
  if (!Array.isArray(r)) throw new Error("Unexpected job-status response");
  return r;
}

async function oneJob(id) {
  const [j] = await jobStatus([id]);
  if (!j) throw new Error("Job not found: " + id);
  return j;
}

async function submit(action, payload, args, label) {
  const started = Date.now();
  const c = await account();
  const st = await api("/api/user-mutable-state");
  const ab = c.abilities || {};
  const speed = args.speed || (st && st.settings && st.settings.speed) || "fast";
  const visibility = args.visibility || (st && st.settings && st.settings.visibility) || "public";
  if (speed === "relax" && !ab.can_relax) throw new Error("This plan cannot use relax mode");
  if (visibility === "stealth" && !ab.can_private) throw new Error("This plan cannot use stealth mode");
  const body = {
    f: { mode: speed, private: visibility === "stealth" },
    channelId: "singleplayer_" + c.user_id,
    projectId: null,
    metadata: { isMobile: null, imagePrompts: null, imageReferences: null, characterReferences: null, depthReferences: null, lightboxOpen: null },
    ...payload,
  };
  console.log(JSON.stringify({ action, phase: "submitting", type: payload.t, speed }));
  const res = await fetch(MJ + "/api/submit-jobs", { method: "POST", credentials: "include", headers: { ...H, "Content-Type": "application/json" }, body: JSON.stringify(body) });
  let r = null;
  try { r = await res.json(); } catch {}
  if (!res.ok) throw new Error("Midjourney rejected the " + label + ": HTTP " + res.status + (r && r.error ? " – " + r.error : ""));
  const failures = r && Array.isArray(r.failure) ? r.failure : [];
  const ids = r && Array.isArray(r.success) ? r.success.map((s) => s.job_id).filter(Boolean) : [];
  if (!ids.length) throw new Error("Midjourney returned no job for the " + label + (failures.length ? ": " + JSON.stringify(failures.map((f) => f.message || f.type || "error")) : "") + ". Check listJobs before retrying.");
  const deadline = started + Math.min(args.waitSeconds ?? 15, 15) * 1000;
  let jobs = ids.map((id) => ({ id, current_status: "submitted" }));
  while (Date.now() + 3000 < deadline) {
    await sleep(3000);
    try { const s = await jobStatus(ids); if (s.length) jobs = s; } catch { console.log(JSON.stringify({ action, phase: "pollError" })); }
    if (jobs.every((j) => j.current_status === "completed" || j.current_status === "failed")) break;
  }
  return { jobs: jobs.map(normalizeJob), completed: jobs.every((j) => j.current_status === "completed") };
}

const MJ_IMAGE = /^https:\/\/(cdn\.midjourney\.com|s\.mj\.run)\//;

function cleanUrl(u) {
  const s = String(u || "").trim();
  let parsed;
  try { parsed = new URL(s); } catch { throw new Error("Invalid image URL: " + s.slice(0, 80)); }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") throw new Error("Image URLs must be http(s)");
  return parsed.href;
}

async function uploadLink(url) {
  const r = await api("/api/storage-upload-link", { method: "POST", body: JSON.stringify({ url: cleanUrl(url) }) });
  const link = r && (r.shortUrl || (r.bucketPathname ? CDN + "/u/" + r.bucketPathname : null));
  if (!link) throw new Error("Midjourney upload returned no URL" + (r && r.error ? ": " + r.error : ""));
  return link;
}

async function ensureMjUrl(url) {
  const u = cleanUrl(url);
  return MJ_IMAGE.test(u) ? u : uploadLink(u);
}

function ratio(w, h) {
  if (!(w > 0 && h > 0)) return null;
  const g = (a, b) => (b ? g(b, a % b) : a);
  const d = g(w, h);
  return w / d + ":" + h / d;
}

const stripFlag = (p, flag) => p.replace(new RegExp("\\s--" + flag + "(?=\\s|$)(\\s+(?!--)\\S+)*", "g"), "");

function checkIndex(job, index) {
  if (/^diffusion_upsample/.test(job.event_type || "")) throw new Error("Job " + job.id + " is already an upscale; pick an image from a grid job");
  if (/video/.test(job.event_type || "")) throw new Error("Job " + job.id + " is a video, not an image grid");
  const n = job.batch_size || 4;
  if (!(index >= 0 && index < n)) throw new Error("index must be between 0 and " + (n - 1));
  if (job.current_status && job.current_status !== "completed") throw new Error("Job " + job.id + " is not completed (" + job.current_status + ")");
}

function upscaleType(jobType) {
  if (/^v9_(diffusion|hd_diffusion|draft_hd_upscaler)$/.test(jobType || "")) return "v9_upscale_4x";
  if (/^v8-[12]_(diffusion|hd_diffusion|edit_diffusion|inpaint_edit_diffusion|draft_hd_upscaler)$/.test(jobType || "")) return "v8_upscale_4x";
  return null;
}

function feedPage(list, limit, nextCursor) {
  if (!Array.isArray(list)) throw new Error("Unexpected Midjourney feed response");
  return { items: list.slice(0, limit).map(normalizeFeed), nextCursor };
}

function pageCursor(cursor, first) {
  if (cursor == null) return first;
  if (!/^\d+$/.test(cursor)) throw new Error("Invalid cursor");
  return Number(cursor);
}

window.ox.install(({ action }) => {
  action("listSessions", {
    async invoke() {
      let c;
      try { c = await api("/api/user-account-credits"); }
      catch (e) { if (e.status === 401 || e.status === 403) return []; throw e; }
      if (!c || typeof c.user_id !== "string") throw new Error("Unexpected Midjourney account response");
      let label = "Midjourney account";
      try {
        const conns = await api("/api/user-connections");
        const u = Array.isArray(conns) && conns.map((x) => x && x.userData).find((d) => d && (d.email || d.displayName));
        if (u) label = u.email || u.displayName;
      } catch {}
      return [{ id: c.user_id, label, url: MJ + "/imagine" }];
    },
  });

  action("login", {
    async invoke() {
      if (!location.pathname.startsWith("/auth/signin")) location.assign(MJ + "/auth/signin");
      return null;
    },
  });

  action("getAccount", {
    async invoke() {
      const c = await account();
      const st = await api("/api/user-mutable-state");
      const ab = c.abilities || {};
      return {
        status: c.status ?? null,
        speed: st && st.settings ? st.settings.speed ?? null : null,
        visibility: st && st.settings ? st.settings.visibility ?? null : null,
        canRelax: !!ab.can_relax,
        canPrivate: !!ab.can_private,
        creditsRemaining: typeof c.total_credits === "number" ? c.total_credits : null,
        creditsTotal: typeof c.credits_total === "number" ? c.credits_total : null,
      };
    },
  });

  action("listJobs", {
    async invoke(args) {
      const limit = Math.min(Math.max(args.limit ?? 10, 1), 100);
      const c = await account();
      const q = new URLSearchParams({ user_id: c.user_id, page_size: String(limit) });
      if (args.cursor) q.set("cursor", args.cursor);
      const r = await api("/api/imagine?" + q);
      if (!r || !Array.isArray(r.data)) throw new Error("Unexpected imagine feed response");
      return { items: r.data.slice(0, limit).map(normalizeJob), nextCursor: r.data.length >= limit && r.cursor ? r.cursor : null };
    },
  });

  action("getJobs", {
    async invoke(args) {
      if (!Array.isArray(args.jobIds) || !args.jobIds.length || args.jobIds.length > 50) throw new Error("Provide 1–50 job IDs");
      return { items: (await jobStatus(args.jobIds)).map(normalizeJob) };
    },
  });

  action("imagine", {
    async invoke(args) {
      let prompt = String(args.prompt || "").trim();
      if (!prompt) throw new Error("Prompt is required");
      const imgs = [];
      for (const u of args.imageUrls || []) imgs.push(await ensureMjUrl(u));
      if (imgs.length) prompt = imgs.join(" ") + " " + prompt;
      const srefs = [];
      for (const s of args.styleRefs || []) srefs.push(/^\d+$/.test(String(s).trim()) ? String(s).trim() : await ensureMjUrl(s));
      if (srefs.length) prompt = stripFlag(prompt, "sref") + " --sref " + srefs.join(" ");
      if (args.omniRef) prompt = stripFlag(prompt, "oref") + " --oref " + (await ensureMjUrl(args.omniRef)) + (/\s--v(ersion)?\s/.test(" " + prompt + " ") ? "" : " --v 7");
      return submit("imagine", { t: "imagine", prompt }, args, "prompt");
    },
  });

  action("uploadImage", {
    async invoke(args) {
      return { url: await uploadLink(args.url) };
    },
  });

  action("editImage", {
    async invoke(args) {
      const instruction = String(args.prompt || "").trim();
      if (!instruction) throw new Error("prompt is required");
      let src, parentJob = null, ar = args.aspectRatio || null;
      if (args.jobId) {
        if (args.imageUrl) throw new Error("Pass either jobId/index or imageUrl, not both");
        const job = await oneJob(args.jobId);
        if (/^diffusion_upsample/.test(job.event_type || "")) {
          src = CDN + "/" + job.id + "/0_0.png";
          parentJob = { job_id: job.id, image_num: 0 };
        } else {
          checkIndex(job, args.index ?? 0);
          src = CDN + "/" + job.id + "/0_" + (args.index ?? 0) + ".png";
          parentJob = { job_id: job.id, image_num: args.index ?? 0 };
        }
        ar = ar || ratio(job.width, job.height);
      } else if (args.imageUrl) {
        src = await ensureMjUrl(args.imageUrl);
      } else throw new Error("Provide jobId (with index) or imageUrl");
      if (ar && !/^\d+:\d+$/.test(ar)) throw new Error("aspectRatio must look like 16:9");
      let prompt = stripFlag(stripFlag(stripFlag(stripFlag(instruction, "edit"), "v"), "version"), "hd");
      if (ar && !/\s--(ar|aspect)\s/.test(" " + prompt + " ")) prompt += " --ar " + ar;
      prompt += " --edit " + src + " --hd --v 8.2";
      return submit("editImage", { t: "edit_diffusion", prompt, editorPageRequest: true, parentJob, imageWasEdited: null }, args, "edit");
    },
  });

  action("animateImage", {
    async invoke(args) {
      const c = await account();
      if (c.status === "trial" || (c.subscription && c.subscription.type === "trial")) throw new Error("Midjourney does not offer video on trial plans; subscribe to animate images");
      const job = await oneJob(args.jobId);
      checkIndex(job, args.index);
      const motion = args.motion === "high" ? "high" : "low";
      const base = String(args.prompt || "").trim() || stripFlag(stripFlag(String(job.full_command || ""), "v"), "version").trim();
      const newPrompt = (stripFlag(stripFlag(base, "motion"), "video") + " --motion " + motion + " --video 1").trim();
      const videoType = "vid_1.1_i2v_" + (args.resolution === "720p" ? "720" : "480");
      return submit("animateImage", { t: "video", videoType, stitch: null, newPrompt, parentJob: { job_id: job.id, image_num: args.index }, animateMode: args.prompt ? "manual" : "auto" }, args, "animation");
    },
  });

  action("upscale", {
    async invoke(args) {
      const job = await oneJob(args.jobId);
      checkIndex(job, args.index);
      const type = upscaleType(job.job_type);
      if (!type) throw new Error("4K upscale is only supported for v8/v9 image jobs (this job is " + job.job_type + ")");
      return submit("upscale", { t: "upscale", type, id: job.id, index: args.index }, args, "upscale");
    },
  });

  action("vary", {
    async invoke(args) {
      const job = await oneJob(args.jobId);
      checkIndex(job, args.index);
      return submit("vary", { t: "vary", strong: !!args.strong, hd: false, id: job.id, index: args.index }, args, "variation");
    },
  });

  action("rerun", {
    async invoke(args) {
      const job = await oneJob(args.jobId);
      if (job.current_status && job.current_status !== "completed") throw new Error("Job " + job.id + " is not completed (" + job.current_status + ")");
      return submit("rerun", { t: "reroll", id: job.id, newPrompt: null }, args, "rerun");
    },
  });

  action("cancelJob", {
    async invoke(args) {
      await api("/api/job-cancel", { method: "POST", body: JSON.stringify({ job_id: args.jobId }) });
      return { jobId: args.jobId, cancelled: true };
    },
  });

  action("likeImage", {
    async invoke(args) {
      const liked = args.liked !== false;
      const job = await oneJob(args.jobId);
      checkIndex(job, args.index);
      const q = new URLSearchParams({ id: job.id, value: String(liked), gridIndex: String(args.index) });
      await api("/api/job-like?" + q, { method: "POST" });
      return { jobId: job.id, index: args.index, liked };
    },
  });

  action("getQueue", {
    async invoke() {
      const q = await api("/api/user-queue");
      if (!q || !Array.isArray(q.running) || !Array.isArray(q.waiting)) throw new Error("Unexpected queue response");
      const id = (x) => String(typeof x === "string" ? x : x && (x.job_id || x.id));
      return { running: q.running.map(id), waiting: q.waiting.map(id) };
    },
  });

  action("listLikes", {
    async invoke(args) {
      const limit = Math.min(Math.max(args.limit ?? 20, 1), 50);
      const q = new URLSearchParams({ scope: "all", _ql: "explore" });
      if (args.cursor) q.set("cursor", args.cursor);
      const r = await api("/api/likes-feed?" + q);
      if (!r || !Array.isArray(r.jobs)) throw new Error("Unexpected likes feed response");
      return feedPage(r.jobs, limit, r.next_cursor ? String(r.next_cursor) : null);
    },
  });

  action("listExplore", {
    async invoke(args) {
      const limit = Math.min(Math.max(args.limit ?? 20, 1), 50);
      const page = pageCursor(args.cursor, 0);
      const q = new URLSearchParams({ page: String(page), feed: args.feed || "top", _ql: "explore" });
      const list = await api("/api/explore?" + q);
      return feedPage(list, limit, Array.isArray(list) && list.length ? String(page + 1) : null);
    },
  });

  action("search", {
    async invoke(args) {
      const query = String(args.query || "").trim();
      if (!query) throw new Error("query is required");
      const limit = Math.min(Math.max(args.limit ?? 10, 1), 50);
      const page = pageCursor(args.cursor, 1);
      const list = await api("/api/explore-vector-search?" + new URLSearchParams({ prompt: query, page: String(page), _ql: "explore" }));
      if (!Array.isArray(list)) throw new Error("Unexpected search response");
      console.log(JSON.stringify({ action: "search", phase: "results", count: list.length }));
      const items = list.slice(0, limit).map((j) => {
        const d = normalizeFeed(j);
        const title = (d.prompt || "Midjourney " + (d.type || "image")).slice(0, 140);
        return { title, url: d.url, snippet: d.author ? "by " + d.author : null, id: d.id, data: d };
      });
      return { items, nextCursor: list.length ? String(page + 1) : null, scope: "Public Midjourney Explore images, similarity-ranked", coverage: "partial" };
    },
  });
});

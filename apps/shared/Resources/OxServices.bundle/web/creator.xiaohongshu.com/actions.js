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

const createFetchCapture = target => {
  const registrations = new Set();
  const recent = [];
  const patternMatches = (pattern, value) => {
    pattern.lastIndex = 0;
    const matched = pattern.test(value);
    pattern.lastIndex = 0;
    return matched;
  };
  const matching = url => [...registrations].filter(registration => patternMatches(registration.pattern, url));
  const settle = (matched, result) => {
    for (const registration of matched) {
      if (!registrations.delete(registration)) continue;
      clearTimeout(registration.timeout);
      if (result.error) registration.reject(result.error);
      else registration.resolve(result.value);
    }
  };
  const canReplay = url => {
    try {
      const page = new URL(target.location.href);
      const request = new URL(url, page);
      return request.hostname === page.hostname && /^\/(?:api|web_api)\//.test(request.pathname);
    } catch {
      return false;
    }
  };
  const capture = (url, read) => {
    const matched = matching(url);
    const replayable = canReplay(url);
    if (matched.length === 0 && !replayable) return;
    const value = read();
    if (replayable) {
      const entry = { url, value };
      recent.push(entry);
      while (recent.length > 32) recent.shift();
      void value.catch(() => {
        const index = recent.indexOf(entry);
        if (index >= 0) recent.splice(index, 1);
      });
    }
    if (matched.length === 0) return;
    void value.then(
      result => settle(matched, { value: result }),
      error => settle(matched, {
        error: new Error(`captured response returned invalid JSON: ${String(error?.message ?? error)}`),
      }),
    );
  };

  const waitForCapture = (pattern, options) => {
    if (options?.replayLatest) {
      for (let index = recent.length - 1; index >= 0; index--) {
        if (patternMatches(pattern, recent[index].url)) return recent[index].value;
      }
    }
    return new Promise((resolve, reject) => {
      const timeoutMs = options?.timeoutMs ?? 10000;
      const registration = { pattern, resolve, reject };
      registration.timeout = setTimeout(() => {
        if (!registrations.delete(registration)) return;
        reject(new Error(`fetch capture timed out after ${timeoutMs}ms for ${pattern}`));
      }, timeoutMs);
      registrations.add(registration);
    });
  };

  if (typeof target.fetch === "function") {
    const originalFetch = target.fetch.bind(target);
    target.fetch = (input, init) => originalFetch(input, init).then(response => {
      const url = input instanceof Request ? input.url : String(input);
      capture(url, () => response.clone().json());
      return response;
    });
  }

  const XHR = target.XMLHttpRequest;
  if (!XHR) return waitForCapture;
  const urls = new WeakMap();
  const originalOpen = XHR.prototype.open;
  const originalSend = XHR.prototype.send;
  XHR.prototype.open = function (...args) {
    urls.set(this, String(args[1] ?? ""));
    return originalOpen.apply(this, args);
  };
  XHR.prototype.send = function (...args) {
    this.addEventListener("loadend", () => {
      const url = urls.get(this) ?? this.responseURL;
      capture(url, async () => this.responseType === "json" ? this.response : JSON.parse(this.responseText));
    }, { once: true });
    return originalSend.apply(this, args);
  };
  return waitForCapture;
};

const waitForCapture = createFetchCapture(window);

window.ox.install(({ action }) => {
    const ORIGIN = "https://creator.xiaohongshu.com";
    const PUBLIC_ORIGIN = "https://www.xiaohongshu.com";
    const number = (value) => {
        const parsed = Number(value);
        return Number.isFinite(parsed) ? parsed : 0;
    };
    const markPageUsed = () => {
        const url = new URL(location.href);
        url.searchParams.set("_ox_used", String(Date.now()));
        history.replaceState({}, "", url);
    };
    const captureData = async (pattern, label, replayLatest) => {
        const capture = waitForCapture;
        if (!capture)
            throw new Error("response capture is unavailable");
        console.log(`capture start endpoint=${label} replay=${replayLatest}`);
        let response;
        try {
            response = await capture(pattern, { timeoutMs: 20000, replayLatest });
        } catch (error) {
            throw new Error(`${label}: the page did not load this data within 20s (Xiaohongshu only serves it to its own signed page requests); reload the page and retry`);
        }
        if (!response || response.success !== true || number(response.code) !== 0) {
            throw new Error(`${label}: ${response?.msg || response?.result || "request failed"}`);
        }
        if (!response.data || typeof response.data !== "object") {
            throw new Error(`${label}: missing response data`);
        }
        console.log(`capture success endpoint=${label}`);
        return response.data;
    };
    const waitFor = async (read, timeoutMs = 8000) => {
        const deadline = Date.now() + timeoutMs;
        while (Date.now() < deadline) {
            const value = read();
            if (value)
                return value;
            await new Promise((resolve) => setTimeout(resolve, 100));
        }
        throw new Error("page state timed out");
    };
    const nextPageButton = () => document.querySelector(".el-pagination button.btn-next:not([disabled]), .el-pagination .btn-next:not(.is-disabled)");
    const analyticsPeriod = (period) => ({
        startTime: number(period?.begin_time),
        endTime: number(period?.end_time),
        summary: String(period?.summary ?? ""),
        publishedNotes: number(period?.publish_note_num),
        publishedImageNotes: number(period?.publish_normal_note_num),
        publishedVideoNotes: number(period?.publish_video_note_num),
        impressions: number(period?.impl_count),
        views: number(period?.view_count),
        profileViews: number(period?.home_view_count),
        likes: number(period?.like_count),
        collects: number(period?.collect_count),
        comments: number(period?.comment_count),
        shares: number(period?.share_count),
        followersGained: number(period?.rise_fans_count),
        followersLost: number(period?.loss_fans_count),
        netFollowersGained: number(period?.net_rise_fans_count),
    });
    const noteUrl = (note) => {
        const id = String(note?.id ?? "");
        if (!id)
            return "";
        const params = new URLSearchParams();
        if (note?.xsec_token)
            params.set("xsec_token", String(note.xsec_token));
        if (note?.xsec_source)
            params.set("xsec_source", String(note.xsec_source));
        const query = params.toString();
        return `${PUBLIC_ORIGIN}/explore/${encodeURIComponent(id)}${query ? `?${query}` : ""}`;
    };
    const creatorNote = (note) => {
        const images = Array.isArray(note?.images_list)
            ? note.images_list
                .map((image) => String(image?.url ?? ""))
                .filter(Boolean)
            : [];
        return {
            id: String(note?.id ?? ""),
            title: String(note?.display_title ?? ""),
            type: String(note?.type ?? ""),
            publishedAt: String(note?.time ?? ""),
            visibleTime: number(note?.visible_time),
            scheduledTime: number(note?.schedule_post_time),
            permissionCode: number(note?.permission_code),
            permissionMessage: String(note?.permission_msg ?? ""),
            tabStatus: number(note?.tab_status),
            sticky: Boolean(note?.sticky),
            cocreated: Boolean(note?.cocreate),
            views: number(note?.view_count),
            likes: number(note?.likes),
            collects: number(note?.collected_count),
            comments: number(note?.comments_count),
            shares: number(note?.shared_count),
            cover: images[0] ?? "",
            images,
            url: noteUrl(note),
        };
    };
    const optionalMetric = (value) => {
        const parsed = Number(value);
        return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
    };
    const visible = (element) => {
        const rect = element.getBoundingClientRect();
        const style = getComputedStyle(element);
        return (rect.width > 0 &&
            rect.height > 0 &&
            style.display !== "none" &&
            style.visibility !== "hidden");
    };
    const noteCard = async (id) => waitFor(() => Array.from(document.querySelectorAll(".note-card")).find((card) => String(card.getAttribute("data-impression") ?? "").includes(id)));
    const dialog = async (text) => waitFor(() => Array.from(document.querySelectorAll("[role='dialog'], .d-modal, .el-dialog"))
        .filter(visible)
        .find((element) => text.test(element.textContent ?? "")));
    const confirmDialog = (container) => {
        const button = Array.from(container.querySelectorAll("button"))
            .filter(visible)
            .find((candidate) => /^(确定|确认)$/.test(candidate.textContent?.trim() ?? ""));
        if (!(button instanceof HTMLElement))
            throw new Error("confirmation control unavailable");
        button.click();
    };
    const captureMutation = async (pattern, label) => {
        const capture = waitForCapture;
        if (!capture)
            throw new Error("response capture is unavailable");
        console.log(`mutation capture start endpoint=${label}`);
        const response = await capture(pattern, {
            timeoutMs: 12000,
            replayLatest: false,
        });
        const success = response?.success === true ||
            (response && "code" in response && number(response.code) === 0) ||
            response?.result?.success === true;
        if (!response || !success) {
            throw new Error(`${label}: ${response?.msg || response?.result?.message || "request failed"}`);
        }
        console.log(`mutation success endpoint=${label}`);
        return response;
    };
    const readStore = (database, name) => new Promise((resolve, reject) => {
        if (!database.objectStoreNames.contains(name))
            return resolve([]);
        const request = database
            .transaction(name, "readonly")
            .objectStore(name)
            .getAll();
        request.onsuccess = () => resolve(Array.isArray(request.result) ? request.result : []);
        request.onerror = () => reject(request.error ?? new Error(`failed to read ${name}`));
    });
    const currentUserId = () => String(document.querySelector("#app")?.__vue_app__?.config
        ?.globalProperties?.$store?.state?.Auth?.userInfo?.userId ??
        window.publish?.getUserState?.()?.userInfo?.value?.id ??
        "");
    const draftTitle = (content) => String(content?.articleTitle ??
        content?.draftStore?.title ??
        content?.title ??
        "");
    const draftDescription = (content) => String(content?.shortTextContent ??
        content?.draftStore?.desc ??
        content?.description ??
        content?.desc ??
        "");
    const draftCover = (content) => {
        const cover = content?.draftStore?.coverUrl ??
            content?.draftStore?.cover ??
            content?.coverUrl ??
            "";
        return typeof cover === "string"
            ? cover
            : String(cover?.url ?? cover?.src ?? "");
    };
    const paginationNumber = (element) => element.querySelector(".d-pagination-page-content")?.textContent?.trim() ??
        "";
    action('login', { async invoke() {
            const destination = `${ORIGIN}/login`;
            if (location.href !== new URL(destination, location.href).href)
                location.assign(destination);
            return null;
        } });
    action('listSessions', { async invoke() {
            const r = await fetch(ORIGIN + '/api/galaxy/creator/home/personal_info', { credentials: 'include', cache: 'no-store', headers: { accept: 'application/json' } });
            if (r.status === 401)
                return [];
            if (!r.ok || r.redirected)
                throw Error('Creator account HTTP ' + r.status);
            const j = await r.json();
            if (j?.success !== true || number(j.code) !== 0 || !j.data)
                throw Error('Unclassified creator account response');
            const id = String(j.data.red_num || '');
            if (!id)
                throw Error('Creator account identity unavailable');
            return [{ id, label: String(j.data.name || id), url: ORIGIN + '/' }];
        } });
    action("getCreatorProfile", {
        async invoke() {
            const data = await captureData(/\/api\/galaxy\/creator\/home\/personal_info(?:\?|$)/, "creator profile", true);
            markPageUsed();
            return {
                name: String(data.name ?? ""),
                avatar: String(data.avatar ?? ""),
                redId: String(data.red_num ?? ""),
                bio: String(data.personal_desc ?? ""),
                followingCount: number(data.follow_count),
                followerCount: number(data.fans_count),
                receivedLikesAndCollects: number(data.faved_count),
                growthLevel: number(data.grow_info?.level),
                growthLevelMinimumFollowers: number(data.grow_info?.min_fans_count),
                growthLevelMaximumFollowers: number(data.grow_info?.max_fans_count),
                liveStatus: number(data.live_info?.live_status),
            };
        },
    });
    action("getCreatorAnalytics", {
        async invoke() {
            const data = await captureData(/\/api\/galaxy\/v2\/creator\/datacenter\/account\/base(?:\?|$)/, "creator analytics", true);
            markPageUsed();
            return {
                sevenDays: analyticsPeriod(data.seven),
                thirtyDays: analyticsPeriod(data.thirty),
            };
        },
    });
    action("listCreatorNotes", {
        async invoke({ cursor } = {}) {
            const page = cursor === undefined ? 0 : Number(cursor);
            if (!Number.isInteger(page) || page < 0)
                throw new Error(`invalid notes cursor: ${cursor}`);
            let data = await captureData(/\/api\/galaxy\/v2\/creator\/note\/user\/posted(?:\?|$)/, "creator notes", true);
            for (let index = 0; index < page; index++) {
                const button = await waitFor(nextPageButton);
                const pending = captureData(/\/api\/galaxy\/v2\/creator\/note\/user\/posted(?:\?|$)/, "creator notes", false);
                button.click();
                data = await pending;
            }
            markPageUsed();
            const items = Array.isArray(data.notes)
                ? data.notes.map(creatorNote)
                : [];
            const nextPage = Number(data.page);
            return {
                items,
                nextCursor: Number.isInteger(nextPage) && nextPage >= 0 ? String(nextPage) : null,
            };
        },
    });
    action("listCreatorActivities", {
        async invoke() {
            const data = await captureData(/\/api\/galaxy\/v2\/creator\/activity_center\/list(?:\?|$)/, "creator activities", true);
            markPageUsed();
            return {
                items: (Array.isArray(data.activity_list)
                    ? data.activity_list
                    : []).map((item) => ({
                    id: String(item.activity_id ?? item.instance_id ?? ""),
                    name: String(item.activity_name ?? ""),
                    image: String(item.picture_link ?? ""),
                    url: String(item.activity_link ?? ""),
                    publishUrl: String(item.pc_post_link ?? ""),
                    startTime: number(item.start_time),
                    endTime: number(item.end_time),
                    status: number(item.activity_status),
                    reward: String(item.activity_reward ?? ""),
                    followed: Boolean(item.focus_status),
                    topics: (Array.isArray(item.topic_infos) ? item.topic_infos : []).map((topic) => ({
                        id: String(topic.id ?? ""),
                        name: String(topic.name ?? ""),
                        url: String(topic.link ?? ""),
                    })),
                })),
                followedCount: number(data.focus_total),
            };
        },
    });
    action("listCreatorInspiration", {
        async invoke() {
            const data = await captureData(/\/api\/galaxy\/creator\/select\/topic\/detail(?:\?|$)/, "creator inspiration", true);
            markPageUsed();
            return {
                groups: (Array.isArray(data) ? data : []).map((group) => ({
                    id: String(group.labelId ?? ""),
                    name: String(group.labelName ?? ""),
                    topics: (Array.isArray(group.selectTopics)
                        ? group.selectTopics
                        : []).map((topic) => ({
                        id: String(topic.id ?? ""),
                        title: String(topic.title ?? ""),
                        url: String(topic.link ?? ""),
                        participantCount: number(topic.joinNum),
                        viewCount: number(topic.viewNum),
                        exampleNotes: (Array.isArray(topic.notes) ? topic.notes : []).map((note) => ({
                            id: String(note.noteId ?? ""),
                            title: String(note.title ?? ""),
                            type: String(note.type ?? ""),
                            likes: number(note.likes),
                            images: (Array.isArray(note.images_list)
                                ? note.images_list
                                : [])
                                .map((image) => String(image?.url ?? image ?? ""))
                                .filter(Boolean),
                        })),
                    })),
                })),
            };
        },
    });
    action("listCreationGuidance", {
        async invoke({ category = "official", cursor, } = {}) {
            const categories = {
                official: { type: 1, label: "官方课程" },
                beginner: { type: 2, label: "新手入门" },
                account: { type: 3, label: "账号运营" },
                content: { type: 4, label: "内容创作" },
                monetization: { type: 5, label: "变现指南" },
            };
            const selected = categories[category];
            if (!selected)
                throw new Error(`invalid guidance category: ${category}`);
            const page = cursor === undefined ? 1 : Number(cursor);
            if (!Number.isInteger(page) || page < 1)
                throw new Error(`invalid guidance cursor: ${cursor}`);
            const pattern = /\/api\/galaxy\/creator\/data\/create_guidance(?:\?|$)/;
            let data;
            const panels = await waitFor(() => {
                const items = Array.from(document.querySelectorAll("section.panel"));
                return items.length >= 2 &&
                    items.every((item) => item.querySelector(".card"))
                    ? items
                    : null;
            });
            const panel = panels[selected.type === 1 ? 0 : 1];
            if (!(panel instanceof HTMLElement))
                throw new Error("creation guidance panel unavailable");
            const categoryButton = Array.from(panel.querySelectorAll(".button-group-item")).find((element) => element.textContent?.trim() === selected.label);
            if (selected.type !== 1 &&
                categoryButton &&
                !categoryButton.classList.contains("active")) {
                const pending = captureData(pattern, "creation guidance", false);
                categoryButton.click();
                data = await pending;
            }
            else if (selected.type === 1 && page === 1) {
                const secondPage = Array.from(panel.querySelectorAll(".d-pagination-page")).find((element) => paginationNumber(element) === "2");
                if (!secondPage)
                    throw new Error("official guidance pagination unavailable");
                const next = captureData(pattern, "creation guidance", false);
                secondPage.click();
                await next;
                const firstPage = await waitFor(() => Array.from(panel.querySelectorAll(".d-pagination-page")).find((element) => paginationNumber(element) === "1"));
                const pending = captureData(pattern, "creation guidance", false);
                firstPage.click();
                data = await pending;
            }
            else {
                data = await captureData(pattern, "creation guidance", true);
            }
            if (page > 1) {
                const pageButton = await waitFor(() => Array.from(panel.querySelectorAll(".d-pagination-page")).find((element) => paginationNumber(element) === String(page)));
                if (!pageButton.classList.contains("--color-bg-primary-light")) {
                    const pending = captureData(pattern, "creation guidance", false);
                    pageButton.click();
                    data = await pending;
                }
            }
            markPageUsed();
            const total = number(data.total);
            return {
                items: (Array.isArray(data.create_guidance)
                    ? data.create_guidance
                    : []).map((item) => ({
                    noteId: String(item.note_id ?? ""),
                    title: String(item.title ?? ""),
                    image: String(item.image ?? ""),
                    url: String(item.link ?? ""),
                    authorId: String(item.user_id ?? ""),
                    authorName: String(item.nickname ?? ""),
                    authorAvatar: String(item.avatar ?? ""),
                    viewCount: number(item.view_count),
                    viewCountText: String(item.display_count_text ?? ""),
                })),
                nextCursor: page * 6 < total ? String(page + 1) : null,
            };
        },
    });
    action("listCreatorNotices", {
        async invoke() {
            const data = await captureData(/\/api\/galaxy\/v2\/creator\/notice(?:\?|$)/, "creator notices", true);
            markPageUsed();
            return {
                items: (Array.isArray(data.notice_list) ? data.notice_list : []).map((item) => ({
                    title: String(item.title ?? ""),
                    url: String(item.link ?? ""),
                    image: String(item.img ?? ""),
                    type: number(item.type),
                    position: number(item.position),
                    backgroundColor: String(item.bg_color ?? ""),
                })),
            };
        },
    });
    action("getLiveAnalytics", {
        async invoke() {
            const data = await captureData(/\/api\/galaxy\/v2\/creator\/datacenter\/livedata\/overview(?:\?|$)/, "live analytics", true);
            const overview = data.live_overview_data ?? {};
            markPageUsed();
            return {
                date: String(overview.dtm ?? ""),
                validLiveCount: number(overview.valid_live_num),
                liveDuration: number(overview.duration_of_live),
                averageViewers: number(overview.average_num_of_viewers),
                averageInteractions: number(overview.average_num_of_interactive),
                newFollowers: number(overview.num_of_new_fans),
                potatoDiamonds: number(overview.num_of_potato_diamonds),
                sellerIncome: number(overview.seller_real_income_amount),
                packageDeals: number(overview.deal_pkg_cnt),
            };
        },
    });
    action("getNoteAnalytics", {
        async invoke({ noteId }) {
            if (!noteId?.trim())
                throw new Error("noteId is required");
            const [base, trend] = await Promise.all([
                captureData(/\/api\/galaxy\/creator\/datacenter\/note\/base(?:\?|$)/, "note analytics", true),
                captureData(/\/api\/galaxy\/creator\/datacenter\/note\/analyze\/audience\/trend(?:\?|$)/, "note audience trend", true),
            ]);
            if (String(base.note_info?.id ?? "") !== noteId)
                throw new Error("note analytics did not match noteId");
            const note = base.note_info ?? {};
            markPageUsed();
            return {
                note: {
                    id: String(note.id ?? ""),
                    title: String(note.desc ?? ""),
                    type: String(note.type ?? ""),
                    cover: String(note.cover_url ?? ""),
                    publishedAt: number(note.post_time),
                    updatedAt: number(note.update_time),
                    auditStatus: number(note.audit_status),
                    tags: (Array.isArray(note.tags) ? note.tags : []).map((tag) => ({
                        id: String(tag.id ?? ""),
                        name: String(tag.name ?? ""),
                        type: String(tag.type ?? ""),
                    })),
                },
                impressions: optionalMetric(base.impl_count),
                views: optionalMetric(base.view_count),
                likes: optionalMetric(base.like_count),
                collects: optionalMetric(base.collect_count),
                comments: optionalMetric(base.comment_count),
                shares: optionalMetric(base.share_count),
                followersGained: optionalMetric(base.rise_fans_count),
                averageViewTime: optionalMetric(base.view_time_avg),
                coverClickRate: optionalMetric(base.cover_click_rate),
                fiveSecondCompletionRate: optionalMetric(base.finish5s_rate),
                fullViewRate: optionalMetric(base.full_view_rate),
                twoSecondExitRate: optionalMetric(base.exit_view2s_rate),
                audienceAvailable: trend.no_data !== true,
                audienceMessage: String(trend.no_data_tip_msg ?? ""),
                images: (Array.isArray(trend.images_list) ? trend.images_list : [])
                    .map((image) => String(image?.url ?? ""))
                    .filter(Boolean),
                videoUrl: String(trend.video?.video_url ?? ""),
            };
        },
    });
    action("listCreatorDrafts", {
        async invoke() {
            const userId = await waitFor(() => currentUserId() || null);
            const databases = typeof indexedDB.databases === "function"
                ? await indexedDB.databases()
                : [];
            if (databases.length &&
                !databases.some((database) => database.name === "draft-database-v1")) {
                return { items: [] };
            }
            const database = await new Promise((resolve, reject) => {
                const request = indexedDB.open("draft-database-v1");
                request.onsuccess = () => resolve(request.result);
                request.onerror = () => reject(request.error ?? new Error("draft database unavailable"));
            });
            const stores = [
                "video-draft",
                "image-draft",
                "article-draft",
                "audio-draft",
            ];
            const records = await Promise.all(stores.map(async (store) => ({
                store,
                items: await readStore(database, store),
            })));
            database.close();
            const items = records
                .flatMap(({ store, items: values }) => values
                .filter((record) => String(record?.uid ?? "") === userId)
                .map((record) => ({
                id: String(record.draftId ?? ""),
                type: store.replace("-draft", ""),
                updatedAt: number(record.timeStamp),
                title: draftTitle(record.content),
                description: draftDescription(record.content),
                cover: draftCover(record.content),
            })))
                .sort((left, right) => right.updatedAt - left.updatedAt);
            markPageUsed();
            return { items };
        },
    });
    action("updateNoteVisibility", {
        async invoke({ noteId, visibility, }) {
            const labels = {
                public: "公开可见",
                private: "仅自己可见",
                friends: "仅互关好友可见",
            };
            const label = labels[visibility];
            if (!noteId?.trim())
                throw new Error("noteId is required");
            if (!label)
                throw new Error(`invalid visibility: ${visibility}`);
            const card = await noteCard(noteId);
            const button = card.querySelectorAll(".note-card__action-btn")[0];
            if (!button)
                throw new Error("note visibility control unavailable");
            button.click();
            const modal = await dialog(/可见|公开|私密/);
            const select = modal.querySelector(".d-select");
            if (!select)
                throw new Error("visibility menu unavailable");
            select.click();
            const option = await waitFor(() => Array.from(document.querySelectorAll(".d-popover .custom-option"))
                .filter(visible)
                .find((element) => element.textContent?.trim() === label));
            if (!(option instanceof HTMLElement))
                throw new Error(`visibility option unavailable: ${label}`);
            option.click();
            const pending = captureMutation(/\/web_api\/sns\/v1\/note\/privacy(?:\?|$)/, "note visibility");
            confirmDialog(modal);
            await pending;
            markPageUsed();
            return { noteId, visibility };
        },
    });
    action("updatePinnedNote", {
        async invoke({ noteId, pinned }) {
            if (!noteId?.trim())
                throw new Error("noteId is required");
            const card = await noteCard(noteId);
            const currentlyPinned = card.getAttribute("show-top") === "true";
            if (currentlyPinned === pinned)
                return { noteId, pinned };
            const button = card.querySelectorAll(".note-card__action-btn")[1];
            if (!button)
                throw new Error("note pin control unavailable");
            button.click();
            const modal = await dialog(/置顶|取消置顶/);
            const pending = captureMutation(/\/api\/galaxy\/creator\/sns\/note\/top(?:\?|$)/, "note pin");
            confirmDialog(modal);
            await pending;
            markPageUsed();
            return { noteId, pinned };
        },
    });
    action("deleteCreatorNote", {
        async invoke({ noteId }) {
            if (!noteId?.trim())
                throw new Error("noteId is required");
            const card = await noteCard(noteId);
            const button = card.querySelector(".note-card__action-btn--del");
            if (!button)
                throw new Error("note delete control unavailable");
            button.click();
            const modal = await dialog(/删除后|删除笔记|无法恢复/);
            const pending = captureMutation(/\/web_api\/sns\/capa\/postgw\/note\/delete(?:\?|$)/, "note deletion");
            confirmDialog(modal);
            await pending;
            markPageUsed();
            return { noteId, deleted: true };
        },
    });
});
